// Shared helpers: rectangles, errors, logging, abandonable worker threads.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

namespace Groot
{
    struct R
    {
        public int X, Y, W, H;
        public R(int x, int y, int w, int h) { X = x; Y = y; W = w; H = h; }
        public static R FromRECT(RECT r) { return new R(r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top); }
        public int Right { get { return X + W; } }
        public int Bottom { get { return Y + H; } }
        public bool Empty { get { return W <= 0 || H <= 0; } }
        public int CX { get { return X + W / 2; } }
        public int CY { get { return Y + H / 2; } }
        public bool Contains(int x, int y) { return x >= X && y >= Y && x < Right && y < Bottom; }
        public R Intersect(R o)
        {
            int x1 = Math.Max(X, o.X), y1 = Math.Max(Y, o.Y);
            int x2 = Math.Min(Right, o.Right), y2 = Math.Min(Bottom, o.Bottom);
            if (x2 <= x1 || y2 <= y1) return new R(0, 0, 0, 0);
            return new R(x1, y1, x2 - x1, y2 - y1);
        }
        public bool Intersects(R o) { return !Intersect(o).Empty; }
        public JObj ToJson()
        {
            var j = new JObj();
            j["x"] = X; j["y"] = Y; j["w"] = W; j["h"] = H;
            return j;
        }
        public static R FromJson(IDictionary<string, object> d)
        {
            return new R(Json.Int(d, "x", 0), Json.Int(d, "y", 0), Json.Int(d, "w", 0), Json.Int(d, "h", 0));
        }
    }

    sealed class OpException : Exception
    {
        public readonly string Code;
        public OpException(string code, string message) : base(message) { Code = code; }
    }

    static class Log
    {
        static readonly object gate = new object();
        static TextWriter err;
        public static void Init()
        {
            try
            {
                var s = Console.OpenStandardError();
                err = new StreamWriter(s, new UTF8Encoding(false)) { AutoFlush = true };
            }
            catch { err = TextWriter.Null; }
        }
        public static void W(string msg)
        {
            if (err == null) return;
            lock (gate)
            {
                try { err.WriteLine("[helper " + DateTime.Now.ToString("HH:mm:ss.fff") + "] " + msg); } catch { }
            }
        }
    }

    static class Clock
    {
        static readonly Stopwatch sw = Stopwatch.StartNew();
        public static double Ms { get { return sw.Elapsed.TotalMilliseconds; } }
        public static long EpochMs { get { return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds; } }
    }

    /// A single worker thread that runs queued actions. If an action exceeds its timeout the whole
    /// lane is abandoned (the stuck thread is left to finish on its own) and a fresh lane takes over,
    /// so one hung cross-process call can never block later operations.
    sealed class Worker
    {
        sealed class Item
        {
            public Action Act;
            public readonly ManualResetEvent Done = new ManualResetEvent(false);
            public Exception Error;
        }

        sealed class Lane
        {
            public readonly Queue<Item> Q = new Queue<Item>();
            public volatile bool Dead;
            public Lane(string name, ApartmentState apt)
            {
                var t = new Thread(Loop);
                t.IsBackground = true;
                t.Name = name;
                t.SetApartmentState(apt);
                t.Start();
            }
            void Loop()
            {
                while (true)
                {
                    Item it;
                    lock (Q)
                    {
                        while (Q.Count == 0 && !Dead) Monitor.Wait(Q);
                        if (Q.Count == 0) return;
                        it = Q.Dequeue();
                    }
                    try { it.Act(); }
                    catch (Exception e) { it.Error = e; }
                    it.Done.Set();
                    if (Dead) return;
                }
            }
        }

        readonly string name;
        readonly ApartmentState apt;
        Lane lane;
        public int Abandoned;

        public Worker(string name, ApartmentState apt) { this.name = name; this.apt = apt; }

        Lane Current()
        {
            lock (this)
            {
                if (lane == null || lane.Dead) lane = new Lane(name, apt);
                return lane;
            }
        }

        /// Runs `a` on the worker. Returns false on timeout (the action may still complete later).
        /// Exceptions thrown by `a` are rethrown on the caller.
        public bool Run(Action a, int timeoutMs)
        {
            var l = Current();
            var it = new Item { Act = a };
            lock (l.Q) { l.Q.Enqueue(it); Monitor.Pulse(l.Q); }
            if (it.Done.WaitOne(Math.Max(1, timeoutMs)))
            {
                it.Done.Close();
                if (it.Error != null)
                {
                    if (it.Error is OpException) throw new OpException(((OpException)it.Error).Code, it.Error.Message);
                    throw new Exception(it.Error.Message, it.Error);
                }
                return true;
            }
            // Timed out: abandon this lane, move queued work to a fresh one.
            List<Item> rest = new List<Item>();
            lock (this)
            {
                if (lane == l)
                {
                    l.Dead = true;
                    lane = null;
                    Abandoned++;
                    Log.W("worker '" + name + "' abandoned a stuck call after " + timeoutMs + " ms");
                }
            }
            lock (l.Q)
            {
                while (l.Q.Count > 0) rest.Add(l.Q.Dequeue());
                Monitor.PulseAll(l.Q);
            }
            if (rest.Count > 0)
            {
                var nl = Current();
                lock (nl.Q) { foreach (var r in rest) nl.Q.Enqueue(r); Monitor.Pulse(nl.Q); }
            }
            return false;
        }

        /// Convenience wrapper returning a value; returns `fallback` on timeout and sets timedOut.
        public T Call<T>(Func<T> f, int timeoutMs, T fallback, out bool timedOut)
        {
            T result = fallback;
            bool ok = Run(delegate { result = f(); }, timeoutMs);
            timedOut = !ok;
            return ok ? result : fallback;
        }
    }

    static class Workers
    {
        /// All UI Automation calls go through this STA lane.
        public static readonly Worker Uia = new Worker("uia", ApartmentState.STA);
        /// Clipboard (needs STA).
        public static readonly Worker Clip = new Worker("clip", ApartmentState.STA);
        /// ShellExecute / launching (may block on UAC or slow shell extensions).
        public static readonly Worker Shell = new Worker("shell", ApartmentState.STA);
    }

    static class Text
    {
        public static string Collapse(string s, int max)
        {
            if (string.IsNullOrEmpty(s)) return "";
            var sb = new StringBuilder(Math.Min(s.Length, max + 1));
            bool space = false;
            for (int i = 0; i < s.Length && sb.Length < max; i++)
            {
                char c = s[i];
                if (char.IsWhiteSpace(c) || c == (char)0x200B || c == (char)0x200E || c == (char)0x200F || c == (char)0x202A || c == (char)0x202C)
                {
                    if (sb.Length > 0) space = true;
                    continue;
                }
                if (char.IsControl(c)) continue;
                if (space) { sb.Append(' '); space = false; if (sb.Length >= max) break; }
                sb.Append(c);
            }
            string r = sb.ToString();
            if (r.Length > 0 && char.IsHighSurrogate(r[r.Length - 1])) r = r.Substring(0, r.Length - 1);
            return r;
        }

        /// Normalizes newlines and drops invisible bidi / zero-width marks; keeps the text otherwise intact.
        public static string CleanValue(string s, int max)
        {
            if (s == null) return null;
            var sb = new StringBuilder(Math.Min(s.Length, max + 8));
            for (int i = 0; i < s.Length && sb.Length < max; i++)
            {
                char c = s[i];
                if (c == '\r') { if (i + 1 < s.Length && s[i + 1] == '\n') continue; c = '\n'; }
                if ((c >= (char)0x200B && c <= (char)0x200F) || (c >= (char)0x202A && c <= (char)0x202E) || (c >= (char)0x2066 && c <= (char)0x2069) || c == (char)0xFEFF) continue;
                sb.Append(c);
            }
            return Truncate(sb.ToString(), max);
        }

        public static string Truncate(string s, int max)
        {
            if (s == null) return null;
            if (s.Length <= max) return s;
            int n = max;
            if (char.IsHighSurrogate(s[n - 1])) n--;
            return s.Substring(0, n);
        }
    }
}
