// Screen capture (GDI BitBlt + CAPTUREBLT), downscale, JPEG encode, frame hashing.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

namespace Groot
{
    /// Coarse grayscale grid of a frame: 32x18 cell averages, plus a hash of it.
    sealed class Grid
    {
        public const int GW = 32, GH = 18;
        public readonly byte[] Cells = new byte[GW * GH];
        public string Hash;
    }

    static class Capture
    {
        static readonly object gate = new object();
        // One cached full-size DIB section reused across captures of the same size.
        static IntPtr memDc = IntPtr.Zero, dib = IntPtr.Zero, bits = IntPtr.Zero, oldObj = IntPtr.Zero;
        static int dibW, dibH;
        // Small DIB the frame is HALFTONE-downscaled into for hashing / change detection.
        const int SW = 128, SH = 72;
        static IntPtr smallDc = IntPtr.Zero, smallDib = IntPtr.Zero, smallBits = IntPtr.Zero;
        static ImageCodecInfo jpegCodec;

        static IntPtr MakeDib(IntPtr refDc, int w, int h, out IntPtr pixels)
        {
            var bmi = new BITMAPINFOHEADER();
            bmi.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
            bmi.biWidth = w;
            bmi.biHeight = -h; // top-down
            bmi.biPlanes = 1;
            bmi.biBitCount = 32;
            bmi.biCompression = 0;
            IntPtr d = N.CreateDIBSection(refDc, ref bmi, 0, out pixels, IntPtr.Zero, 0);
            if (d == IntPtr.Zero) throw new OpException("failed", "CreateDIBSection failed");
            return d;
        }

        static void EnsureDib(int w, int h)
        {
            if (dib != IntPtr.Zero && dibW == w && dibH == h) return;
            if (dib != IntPtr.Zero)
            {
                N.SelectObject(memDc, oldObj);
                N.DeleteObject(dib);
                dib = IntPtr.Zero;
            }
            IntPtr screen = N.GetDC(IntPtr.Zero);
            try
            {
                if (memDc == IntPtr.Zero) memDc = N.CreateCompatibleDC(screen);
                dib = MakeDib(screen, w, h, out bits);
                oldObj = N.SelectObject(memDc, dib);
                dibW = w; dibH = h;
            }
            finally { N.ReleaseDC(IntPtr.Zero, screen); }
        }

        static void EnsureSmall()
        {
            if (smallDib != IntPtr.Zero) return;
            IntPtr screen = N.GetDC(IntPtr.Zero);
            try
            {
                smallDc = N.CreateCompatibleDC(screen);
                smallDib = MakeDib(screen, SW, SH, out smallBits);
                N.SelectObject(smallDc, smallDib);
            }
            finally { N.ReleaseDC(IntPtr.Zero, screen); }
        }

        static void Blit(R r)
        {
            EnsureDib(r.W, r.H);
            IntPtr screen = N.GetDC(IntPtr.Zero);
            try
            {
                if (!N.BitBlt(memDc, 0, 0, r.W, r.H, screen, r.X, r.Y, N.SRCCOPY | (NoCaptureBlt ? 0 : N.CAPTUREBLT)))
                    throw new OpException("failed", "BitBlt failed (" + Marshal.GetLastWin32Error() + ")");
                N.GdiFlush();
            }
            finally { N.ReleaseDC(IntPtr.Zero, screen); }
        }

        /// 32x18 grid straight from a full-resolution 32bpp frame (every 2nd pixel in x and y).
        static unsafe Grid GridFromBits(IntPtr px0, int w, int h)
        {
            var g = new Grid();
            int[] sum = new int[Grid.GW * Grid.GH];
            int[] cnt = new int[Grid.GW * Grid.GH];
            int[] cellOfX = new int[w];
            for (int x = 0; x < w; x++) cellOfX[x] = x * Grid.GW / w;
            byte* p0 = (byte*)px0.ToPointer();
            for (int y = 0; y < h; y += 2)
            {
                int rowBase = (y * Grid.GH / h) * Grid.GW;
                byte* row = p0 + (long)y * w * 4;
                for (int x = 0; x < w; x += 2)
                {
                    byte* p = row + x * 4;
                    int ci = rowBase + cellOfX[x];
                    sum[ci] += (p[2] * 77 + p[1] * 150 + p[0] * 29) >> 8;
                    cnt[ci]++;
                }
            }
            for (int i = 0; i < sum.Length; i++) g.Cells[i] = (byte)(cnt[i] > 0 ? sum[i] / cnt[i] : 0);
            g.Hash = HashCells(g.Cells);
            return g;
        }

        static string HashCells(byte[] cells)
        {
            ulong hash = 14695981039346656037UL;
            for (int i = 0; i < cells.Length; i++)
            {
                hash ^= (ulong)(cells[i] >> 3);
                hash *= 1099511628211UL;
            }
            return hash.ToString("x16");
        }

        /// Sample of the live screen region `r` for change detection. Any GDI screen read is
        /// vsync-bound on this machine (a 128x72 BitBlt costs a full 16.7 ms frame, the full frame
        /// two), and HALFTONE StretchBlt from the screen is no cheaper than a full BitBlt, so we grab
        /// the full frame and reduce it in C# (~1.5 ms). Same path as the snapshot frameHash.
        public static Grid Sample(R r)
        {
            lock (gate)
            {
                Blit(r);
                return GridFromBits(bits, r.W, r.H);
            }
        }

        public sealed class Shot
        {
            public string Base64;
            public int Width, Height;
            public string Hash;
            public double CaptureMs, EncodeMs, HashMs, ScaleMs;
        }

        static ImageCodecInfo Jpeg()
        {
            if (jpegCodec != null) return jpegCodec;
            foreach (var c in ImageCodecInfo.GetImageEncoders())
                if (c.FormatID == ImageFormat.Jpeg.Guid) { jpegCodec = c; break; }
            return jpegCodec;
        }

        static readonly bool NoCaptureBlt = Environment.GetEnvironmentVariable("GROOT_NOCAPTUREBLT") == "1";
        public static string ScaleMode = Environment.GetEnvironmentVariable("GROOT_SCALE") ?? "box";

        /// Area-averaging (box filter with fractional edge weights) downscale of the captured 32bpp
        /// frame into a 24bpp bitmap. Separable, fixed-point; exact for any ratio <= 1.
        static unsafe void BoxScale(int sw, int sh, Bitmap dst)
        {
            int dw = dst.Width, dh = dst.Height;
            int[] xStart, xCount, xW; int xTaps;
            int[] yStart, yCount, yW; int yTaps;
            Weights(sw, dw, out xStart, out xCount, out xW, out xTaps);
            Weights(sh, dh, out yStart, out yCount, out yW, out yTaps);
            // Horizontal pass into an int buffer (dw x sh x 3), values scaled by 2^12.
            int[] tmp = new int[dw * sh * 3];
            byte* src0 = (byte*)bits.ToPointer();
            fixed (int* t0p = tmp)
            fixed (int* xwp = xW)
            {
                IntPtr t0i = new IntPtr(t0p), xwi = new IntPtr(xwp);
                // Rows are independent: split both passes across cores.
                System.Threading.Tasks.Parallel.For(0, Bands(sh), delegate (int band)
                {
                int* t0 = (int*)t0i.ToPointer(); int* xw = (int*)xwi.ToPointer();
                int yFrom = band * sh / Bands(sh), yTo = (band + 1) * sh / Bands(sh);
                for (int y = yFrom; y < yTo; y++)
                {
                    byte* srow = src0 + (long)y * sw * 4;
                    int* trow = t0 + (long)y * dw * 3;
                    for (int x = 0; x < dw; x++)
                    {
                        int s = xStart[x], c = xCount[x];
                        int* w = xw + x * xTaps;
                        int b = 0, g = 0, r = 0;
                        byte* p = srow + s * 4;
                        for (int k = 0; k < c; k++, p += 4)
                        {
                            int wk = w[k];
                            b += p[0] * wk; g += p[1] * wk; r += p[2] * wk;
                        }
                        trow[x * 3] = b; trow[x * 3 + 1] = g; trow[x * 3 + 2] = r;
                    }
                }
                });
                var data = dst.LockBits(new Rectangle(0, 0, dw, dh), ImageLockMode.WriteOnly, PixelFormat.Format24bppRgb);
                try
                {
                    IntPtr d0i = data.Scan0;
                    int stride = data.Stride;
                    fixed (int* ywp = yW)
                    {
                        IntPtr ywi = new IntPtr(ywp);
                        System.Threading.Tasks.Parallel.For(0, Bands(dh), delegate (int band)
                        {
                        byte* d0 = (byte*)d0i.ToPointer(); int* yw = (int*)ywi.ToPointer(); int* t0 = (int*)t0i.ToPointer();
                        int yFrom = band * dh / Bands(dh), yTo = (band + 1) * dh / Bands(dh);
                        for (int y = yFrom; y < yTo; y++)
                        {
                            byte* drow = d0 + (long)y * stride;
                            int s = yStart[y], c = yCount[y];
                            int* w = yw + y * yTaps;
                            for (int x = 0; x < dw * 3; x++)
                            {
                                long acc = 0;
                                int* col = t0 + (long)s * dw * 3 + x;
                                for (int k = 0; k < c; k++, col += dw * 3) acc += (long)(*col) * w[k];
                                int v = (int)((acc + (1L << 23)) >> 24);
                                drow[x] = (byte)(v > 255 ? 255 : v);
                            }
                        }
                        });
                    }
                }
                finally { dst.UnlockBits(data); }
            }
        }

        static int Bands(int rows) { return Math.Max(1, Math.Min(Environment.ProcessorCount, rows / 32)); }

        /// Per destination pixel: first source pixel, tap count and 12-bit weights summing to 4096.
        static void Weights(int srcN, int dstN, out int[] start, out int[] count, out int[] w, out int taps)
        {
            double ratio = srcN / (double)dstN;
            taps = (int)Math.Ceiling(ratio) + 2;
            start = new int[dstN]; count = new int[dstN]; w = new int[dstN * taps];
            for (int i = 0; i < dstN; i++)
            {
                double a = i * ratio, b = Math.Min(srcN, (i + 1) * ratio);
                int s = (int)Math.Floor(a), e = Math.Min(srcN, (int)Math.Ceiling(b));
                if (e <= s) e = Math.Min(srcN, s + 1);
                start[i] = s; count[i] = e - s;
                int sum = 0;
                for (int k = 0; k < e - s; k++)
                {
                    double lo = Math.Max(a, s + k), hi = Math.Min(b, s + k + 1);
                    int wk = (int)Math.Round(Math.Max(0, hi - lo) / ratio * 4096);
                    w[i * taps + k] = wk; sum += wk;
                }
                // Fix rounding so weights sum to exactly 4096.
                int fixIdx = i * taps + (e - s) / 2;
                w[fixIdx] += 4096 - sum;
            }
        }

        static void Downscale(R r, Bitmap scaled, double scale)
        {
            int dw = scaled.Width, dh = scaled.Height;
            if (ScaleMode == "box" && scale < 1.0) { BoxScale(r.W, r.H, scaled); return; }
            using (var src = new Bitmap(r.W, r.H, r.W * 4, PixelFormat.Format32bppRgb, bits))
            using (var g = Graphics.FromImage(scaled))
            {
                g.CompositingMode = CompositingMode.SourceCopy;
                g.CompositingQuality = CompositingQuality.HighSpeed;
                g.PixelOffsetMode = PixelOffsetMode.Half;
                g.SmoothingMode = SmoothingMode.None;
                g.InterpolationMode = scale >= 1.0 ? InterpolationMode.NearestNeighbor
                    : ScaleMode == "bilinear" ? InterpolationMode.Bilinear : InterpolationMode.HighQualityBilinear;
                using (var attrs = new ImageAttributes())
                {
                    attrs.SetWrapMode(WrapMode.TileFlipXY);
                    g.DrawImage(src, new Rectangle(0, 0, dw, dh), 0, 0, r.W, r.H, GraphicsUnit.Pixel, attrs);
                }
            }
        }

        /// Captures `r`, downscales to maxEdge (never upscales) and JPEG-encodes it.
        public static Shot Grab(R r, int maxEdge, int quality)
        {
            var shot = new Shot();
            double t0 = Clock.Ms;
            Bitmap scaled;
            double tScale, tHash;
            lock (gate)
            {
                Blit(r);
                double t1 = Clock.Ms;
                shot.CaptureMs = t1 - t0;
                shot.Hash = GridFromBits(bits, r.W, r.H).Hash;
                tHash = Clock.Ms;
                double scale = Math.Min(1.0, maxEdge / (double)Math.Max(r.W, r.H));
                int dw = Math.Max(1, (int)Math.Round(r.W * scale)), dh = Math.Max(1, (int)Math.Round(r.H * scale));
                scaled = new Bitmap(dw, dh, PixelFormat.Format24bppRgb);
                Downscale(r, scaled, scale);
                tScale = Clock.Ms;
                shot.Width = dw; shot.Height = dh;
            }
            shot.HashMs = tHash - t0 - shot.CaptureMs;
            shot.ScaleMs = tScale - tHash;
            using (scaled)
            using (var ms = new MemoryStream(256 * 1024))
            {
                var ep = new EncoderParameters(1);
                ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)Math.Max(1, Math.Min(100, quality)));
                scaled.Save(ms, Jpeg(), ep);
                ep.Dispose();
                shot.Base64 = Convert.ToBase64String(ms.GetBuffer(), 0, (int)ms.Length);
            }
            // encodeMs covers hashing + downscale + JPEG + base64 (everything after the raw grab).
            shot.EncodeMs = Clock.Ms - t0 - shot.CaptureMs;
            return shot;
        }

        /// Diagnostics: median ms of GDI capture primitives on region r.
        public static JObj Bench(R r, int runs)
        {
            var res = new JObj();
            Func<Action, double> time = delegate (Action a)
            {
                var t = new List<double>();
                for (int i = 0; i < runs; i++) { double s = Clock.Ms; a(); t.Add(Clock.Ms - s); }
                t.Sort();
                return Math.Round(t[t.Count / 2], 2);
            };
            lock (gate)
            {
                EnsureDib(r.W, r.H);
                EnsureSmall();
                IntPtr screen = N.GetDC(IntPtr.Zero);
                try
                {
                    res["bitbltFull"] = time(delegate { N.BitBlt(memDc, 0, 0, r.W, r.H, screen, r.X, r.Y, N.SRCCOPY | N.CAPTUREBLT); N.GdiFlush(); });
                    res["bitbltFullNoCaptureBlt"] = time(delegate { N.BitBlt(memDc, 0, 0, r.W, r.H, screen, r.X, r.Y, N.SRCCOPY); N.GdiFlush(); });
                    res["bitbltQuarter"] = time(delegate { N.BitBlt(memDc, 0, 0, r.W / 2, r.H / 2, screen, r.X, r.Y, N.SRCCOPY | N.CAPTUREBLT); N.GdiFlush(); });
                    res["bitblt128x72"] = time(delegate { N.BitBlt(memDc, 0, 0, 128, 72, screen, r.X, r.Y, N.SRCCOPY | N.CAPTUREBLT); N.GdiFlush(); });
                    res["stretchHalftoneScreen"] = time(delegate
                    {
                        N.SetStretchBltMode(smallDc, 4); N.SetBrushOrgEx(smallDc, 0, 0, IntPtr.Zero);
                        N.StretchBlt(smallDc, 0, 0, SW, SH, screen, r.X, r.Y, r.W, r.H, N.SRCCOPY | N.CAPTUREBLT); N.GdiFlush();
                    });
                    res["stretchColorOnColorScreen"] = time(delegate
                    {
                        N.SetStretchBltMode(smallDc, 3);
                        N.StretchBlt(smallDc, 0, 0, SW, SH, screen, r.X, r.Y, r.W, r.H, N.SRCCOPY | N.CAPTUREBLT); N.GdiFlush();
                    });
                    res["stretchHalftoneFromMem"] = time(delegate
                    {
                        N.SetStretchBltMode(smallDc, 4); N.SetBrushOrgEx(smallDc, 0, 0, IntPtr.Zero);
                        N.StretchBlt(smallDc, 0, 0, SW, SH, memDc, 0, 0, r.W, r.H, N.SRCCOPY); N.GdiFlush();
                    });
                    res["gridFromFullBits"] = time(delegate { GridFromBits(bits, r.W, r.H); });
                }
                finally { N.ReleaseDC(IntPtr.Zero, screen); }
            }
            return res;
        }

        /// Clamps a capture rect to the virtual screen.
        public static R Clamp(R r)
        {
            R vs = Win.VirtualScreen();
            R c = r.Intersect(vs);
            if (c.Empty) throw new OpException("invalid", "capture region is outside the screen");
            return c;
        }
    }
}
