// Snapshot (image + UIA tree + windows) and waitStable.
using System;
using System.Collections.Generic;
using System.Threading;

namespace Groot
{
    static class Snap
    {
        static bool IsChromium(string cls) { return cls != null && cls.StartsWith("Chrome_WidgetWin_"); }

        static List<WalkRoot> BuildRoots(string scope, IntPtr fg, List<WinRec> windows)
        {
            var roots = new List<WalkRoot>();
            R vs = Win.VirtualScreen();
            if (scope == "all")
            {
                var occ = new List<R>();
                foreach (var w in windows)
                {
                    if (w.Minimized) continue;
                    R clip = w.Rect.Intersect(vs);
                    if (clip.Empty) continue;
                    roots.Add(new WalkRoot { Hwnd = w.Hwnd, Clip = clip, Occluders = new List<R>(occ), Chromium = IsChromium(w.Class) });
                    occ.Add(w.Rect);
                }
            }
            else if (fg != IntPtr.Zero)
            {
                // Popups (menus, dropdowns, flyouts) above the foreground window belong to it.
                uint fgPid = N.Pid(fg);
                int popups = 0;
                R fgRect = R.FromRECT(N.FrameBounds(fg));
                R near = new R(fgRect.X - 16, fgRect.Y - 16, fgRect.W + 32, fgRect.H + 32);
                foreach (var h in Win.ZOrder())
                {
                    if (h == fg) break;
                    if (popups >= 5) break;
                    uint pid = N.Pid(h);
                    if (Win.IsSelf(pid)) continue;
                    string cls = N.ClassName(h);
                    // The taskbar & desktop belong to explorer.exe too: never treat them as File Explorer popups.
                    if (cls == "Shell_TrayWnd" || cls == "Shell_SecondaryTrayWnd" || cls == "Progman" || cls == "WorkerW" || cls == "NotifyIconOverflowWindow") continue;
                    if (!R.FromRECT(N.FrameBounds(h)).Intersects(near)) continue;
                    // Menus from any process (#32768), or any window of the same process that sits above
                    // the foreground window and overlaps it (flyouts, dropdowns, XAML popup hosts).
                    bool menu = cls == "#32768";
                    if (!menu && pid != fgPid) continue;
                    R r = R.FromRECT(N.FrameBounds(h)).Intersect(vs);
                    if (r.Empty || r.W * r.H < 64) continue;
                    roots.Add(new WalkRoot { Hwnd = h, Clip = r, Chromium = IsChromium(cls) });
                    popups++;
                }
                R fr = R.FromRECT(N.FrameBounds(fg)).Intersect(vs);
                if (!fr.Empty) roots.Add(new WalkRoot { Hwnd = fg, Clip = fr, Chromium = IsChromium(N.ClassName(fg)) });
            }
            if (scope == "shell" || scope == "all")
            {
                var seen = new HashSet<IntPtr>();
                foreach (var r in roots) seen.Add(r.Hwnd);
                foreach (var h in Win.ZOrder())
                {
                    if (seen.Contains(h)) continue;
                    string cls = N.ClassName(h);
                    bool add = false;
                    if (cls == "Shell_TrayWnd" || cls == "Shell_SecondaryTrayWnd") add = true;
                    else if (cls == "Windows.UI.Core.CoreWindow")
                    {
                        string p = Win.ProcessName(N.Pid(h));
                        add = p == "startmenuexperiencehost.exe" || p == "searchhost.exe" || p == "searchapp.exe" || p == "shellexperiencehost.exe";
                    }
                    if (!add) continue;
                    R r = R.FromRECT(N.FrameBounds(h)).Intersect(vs);
                    if (r.Empty) continue;
                    // Start/Search sit above everything: walk them first.
                    var root = new WalkRoot { Hwnd = h, Clip = r };
                    if (cls == "Windows.UI.Core.CoreWindow") roots.Insert(0, root); else roots.Add(root);
                    seen.Add(h);
                }
            }
            return roots;
        }

        public static JObj Take(IDictionary<string, object> req)
        {
            double t0 = Clock.Ms;
            long at = Clock.EpochMs;
            long gen = Uia.NextGen();
            var imgOpt = Json.Obj(req, "image");
            var treeOpt = Json.Obj(req, "tree");

            IntPtr fg = Win.EffectiveForeground();
            POINT cur; N.GetCursorPos(out cur);
            IntPtr mon = fg != IntPtr.Zero ? Win.MonitorOf(fg) : N.MonitorFromPoint(cur, N.MONITOR_DEFAULTTONEAREST);
            R monRect = Win.MonitorRect(mon, false);

            // Start the capture in parallel with the tree walk.
            Capture.Shot shot = null;
            Exception capErr = null;
            R region = monRect;
            ManualResetEvent capDone = null;
            if (imgOpt != null)
            {
                var regionObj = Json.Obj(imgOpt, "region");
                if (regionObj != null) region = Capture.Clamp(R.FromJson(regionObj));
                int maxEdge = Math.Max(16, Json.Int(imgOpt, "maxEdge", 1280));
                int quality = Json.Int(imgOpt, "quality", 70);
                capDone = new ManualResetEvent(false);
                R rg = region;
                ThreadPool.QueueUserWorkItem(delegate
                {
                    try { shot = Capture.Grab(rg, maxEdge, quality); }
                    catch (Exception e) { capErr = e; }
                    capDone.Set();
                });
            }

            var windows = Win.List();
            WinRec fgRec = null;
            foreach (var w in windows) if (w.Hwnd == fg) { fgRec = w; break; }
            if (fgRec == null && fg != IntPtr.Zero) fgRec = Win.Describe(fg, fg);

            var elements = new List<object>();
            bool complete = true;
            double treeMs = 0;
            int calls = 0, visited = 0;
            if (treeOpt != null)
            {
                double tt = Clock.Ms;
                string scope = Json.Str(treeOpt, "scope", "foreground");
                int max = Math.Max(1, Json.Int(treeOpt, "maxElements", 150));
                int timeout = Math.Max(50, Json.Int(treeOpt, "timeoutMs", 1500));
                // Optional: walk a specific window instead of the foreground one (no focus change).
                IntPtr treeFg = fg;
                long th = Json.Long(treeOpt, "hwnd", 0);
                if (th != 0)
                {
                    treeFg = new IntPtr(th);
                    if (!N.IsWindow(treeFg)) throw new OpException("not_found", "window " + th + " does not exist");
                }
                var roots = BuildRoots(scope, treeFg, windows);
                var res = new WalkResult();
                double deadline = Clock.Ms + timeout;
                int[] abandon = new int[1];
                bool finished = Workers.Uia.Run(delegate
                {
                    Uia.Walk(roots, max, deadline, res, delegate { return Volatile.Read(ref abandon[0]) != 0; });
                    List<ElRec> snapshotList;
                    lock (res.Elements) snapshotList = new List<ElRec>(res.Elements);
                    Uia.FillDocumentText(snapshotList, deadline + 100);
                }, timeout + 300);
                if (!finished)
                {
                    Volatile.Write(ref abandon[0], 1);
                    complete = false;
                    Log.W("tree walk hit its hard timeout; returning partial results");
                }
                List<ElRec> found;
                lock (res.Elements) found = new List<ElRec>(res.Elements);
                if (!res.Complete) complete = false;
                bool trimmed;
                var sel = Uia.Select(found, max, out trimmed);
                if (trimmed) complete = false;
                var ordered = Uia.ReadingOrder(sel);
                for (int i = 0; i < ordered.Count; i++)
                {
                    ordered[i].Id = i + 1;
                    elements.Add(ordered[i].ToJson());
                }
                Uia.Store(gen, ordered);
                calls = res.Calls; visited = res.Visited;
                treeMs = Clock.Ms - tt;
            }

            if (capDone != null)
            {
                capDone.WaitOne(10000);
                if (capErr != null)
                {
                    if (capErr is OpException) throw capErr;
                    throw new OpException("failed", "capture failed: " + capErr.Message);
                }
            }

            var j = new JObj();
            j["gen"] = gen;
            j["at"] = at;
            var screen = new JObj();
            screen["rect"] = monRect.ToJson();
            screen["scale"] = Win.MonitorScale(mon);
            j["screen"] = screen;
            var cj = new JObj(); cj["x"] = cur.X; cj["y"] = cur.Y;
            j["cursor"] = cj;
            j["foreground"] = fgRec != null ? (object)fgRec.ToJson() : Json.Null;
            var wl = new List<object>();
            foreach (var w in windows) wl.Add(w.ToJson());
            j["windows"] = wl;
            j["elements"] = elements;
            j["treeComplete"] = complete;
            if (shot != null)
            {
                var img = new JObj();
                img["base64"] = shot.Base64;
                img["mime"] = "image/jpeg";
                img["width"] = shot.Width;
                img["height"] = shot.Height;
                img["region"] = region.ToJson();
                j["image"] = img;
                j["frameHash"] = shot.Hash;
            }
            var tm = new JObj();
            tm["captureMs"] = Math.Round(shot != null ? shot.CaptureMs : 0, 1);
            tm["encodeMs"] = Math.Round(shot != null ? shot.EncodeMs : 0, 1);
            tm["treeMs"] = Math.Round(treeMs, 1);
            tm["totalMs"] = Math.Round(Clock.Ms - t0, 1);
            j["timings"] = tm;
            if (shot != null)
            {
                var d = new JObj(); d["hashMs"] = Math.Round(shot.HashMs, 1); d["scaleMs"] = Math.Round(shot.ScaleMs, 1);
                d["jpegMs"] = Math.Round(shot.EncodeMs - shot.HashMs - shot.ScaleMs, 1);
                j["imageStats"] = d;
            }
            if (treeOpt != null)
            {
                // Diagnostics (not part of the contract; ignored by typed consumers).
                var dbg = new JObj(); dbg["uiaCalls"] = calls; dbg["visited"] = visited;
                j["treeStats"] = dbg;
            }
            return j;
        }

        // ---- waitStable -------------------------------------------------------------
        // The screen is sampled every ~30 ms as a 32x18 grid of grayscale cell averages (from a
        // HALFTONE-downscaled grab, no full-size copy). Each cell keeps its own "last changed"
        // time, compared against a per-cell reference value with a small tolerance (so a blinking
        // caret or a few-pixel change does not count, while slow fades still accumulate).
        // A cell that keeps changing for a sustained period (video, spinner, animated ad) becomes
        // "busy" and is excluded; the screen is stable once every non-busy cell has been unchanged
        // for quietMs. Exclusion is retroactive (busy cells' earlier changes stop counting), but a
        // change in any non-busy cell, e.g. a dialog opening beside a video, still resets the timer.

        const int CellTolerance = 3;      // |delta| > 3 gray levels counts as a change
        const int SamplePeriodMs = 30;
        const int BusyWindow = 10;        // samples of history per cell
        const int BusyMinChanges = 6;     // changed in >= 6 of the last 10 samples ...
        const int BusyMinRunMs = 300;     // ... for at least 300 ms (outlasts open/close animations)
        const double BusyMaxShare = 0.5;  // if more than half the screen is "busy" it is a real transition

        static int PopCount(int v) { int c = 0; while (v != 0) { v &= v - 1; c++; } return c; }

        public static JObj WaitStable(IDictionary<string, object> req)
        {
            int quiet = Math.Max(0, Json.Int(req, "quietMs", 200));
            int timeout = Math.Max(0, Json.Int(req, "timeoutMs", 3000));
            string until = Json.Str(req, "untilWindow", null);
            if (until != null) until = until.Trim().ToLowerInvariant();
            if (until != null && until.Length == 0) until = null;

            const int n = Grid.GW * Grid.GH;
            double start = Clock.Ms;
            var lastChange = new double[n];
            var runStart = new double[n];
            var hist = new int[n];
            var reference = new byte[n];
            var busy = new bool[n];
            bool haveRef = false;
            R prevRegion = new R(0, 0, 0, 0);
            string hash = "";
            bool stable = false;
            int busyUsed = 0;
            int samples = 0;
            for (int i = 0; i < n; i++) { lastChange[i] = start; runStart[i] = -1; }

            while (true)
            {
                double tick = Clock.Ms;
                IntPtr fg = Win.EffectiveForeground();
                if (until != null && fg != IntPtr.Zero)
                {
                    var d = Win.Describe(fg, fg);
                    if (d.Title.ToLowerInvariant().Contains(until) || d.Process.Contains(until)) stable = true;
                }
                R region = Win.MonitorRect(fg != IntPtr.Zero ? Win.MonitorOf(fg) : N.MonitorFromPoint(new POINT(), N.MONITOR_DEFAULTTOPRIMARY), false);
                Grid g = Capture.Sample(region);
                samples++;
                hash = g.Hash;
                double now = Clock.Ms;
                if (stable) break;

                bool regionChanged = region.X != prevRegion.X || region.Y != prevRegion.Y || region.W != prevRegion.W || region.H != prevRegion.H;
                if (!haveRef || regionChanged)
                {
                    // First sample (or the foreground moved to another monitor): start over.
                    Array.Copy(g.Cells, reference, n);
                    if (haveRef) for (int i = 0; i < n; i++) { lastChange[i] = now; hist[i] = 0; runStart[i] = -1; busy[i] = false; }
                    haveRef = true;
                    prevRegion = region;
                }
                else
                {
                    for (int i = 0; i < n; i++)
                    {
                        int delta = g.Cells[i] - reference[i];
                        bool changed = delta > CellTolerance || delta < -CellTolerance;
                        hist[i] = ((hist[i] << 1) | (changed ? 1 : 0)) & ((1 << BusyWindow) - 1);
                        if (changed)
                        {
                            reference[i] = g.Cells[i];
                            lastChange[i] = now;
                            if (runStart[i] < 0) runStart[i] = now;
                        }
                        else if ((hist[i] & 0x7) == 0) runStart[i] = -1; // quiet for 3 samples: activity run over
                        if (!busy[i] && runStart[i] >= 0 && now - runStart[i] >= BusyMinRunMs && PopCount(hist[i]) >= BusyMinChanges)
                            busy[i] = true;
                    }
                }

                int busyCount = 0;
                for (int i = 0; i < n; i++) if (busy[i]) busyCount++;
                bool exclude = busyCount > 0 && busyCount <= n * BusyMaxShare;
                busyUsed = exclude ? busyCount : 0;
                double quietSince = start;
                for (int i = 0; i < n; i++)
                {
                    if (exclude && busy[i]) continue;
                    if (lastChange[i] > quietSince) quietSince = lastChange[i];
                }
                if (now - quietSince >= quiet && now - start >= quiet) { stable = true; break; }
                if (now - start >= timeout) break;
                double next = Math.Min(SamplePeriodMs - (Clock.Ms - tick), timeout - (Clock.Ms - start));
                if (next >= 1) Thread.Sleep((int)next);
            }
            var j = new JObj();
            j["stable"] = stable;
            j["ms"] = Math.Round(Clock.Ms - start, 1);
            j["frameHash"] = hash;
            j["busyCells"] = busyUsed;
            j["samples"] = samples;
            return j;
        }
    }
}

