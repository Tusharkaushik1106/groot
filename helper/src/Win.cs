// Top-level window enumeration, process info, elevation, focusing and window operations.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace Groot
{
    sealed class WinRec
    {
        public IntPtr Hwnd;
        public string Title;
        public string Process;
        public uint Pid;
        public R Rect;
        public bool Minimized;
        public bool Foreground;
        public bool Elevated;
        public string Class;

        public JObj ToJson()
        {
            var j = new JObj();
            j["hwnd"] = Hwnd.ToInt64();
            j["title"] = Title;
            j["process"] = Process;
            j["pid"] = (long)Pid;
            j["rect"] = Rect.ToJson();
            j["minimized"] = Minimized;
            j["foreground"] = Foreground;
            j["elevated"] = Elevated;
            return j;
        }
    }

    static class Win
    {
        /// Windows of this pid (the Electron main process) are Groot's own UI: excluded from window
        /// lists and never treated as the target "foreground" window.
        public static uint IgnorePid;
        public static readonly uint SelfPid = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
        static bool selfElevated;

        sealed class ProcInfo { public string Name; public bool Elevated; public long At; }
        static readonly Dictionary<uint, ProcInfo> procCache = new Dictionary<uint, ProcInfo>();

        public static void Init()
        {
            selfElevated = TokenElevated(System.Diagnostics.Process.GetCurrentProcess().Handle);
        }

        public static bool IsSelf(uint pid) { return pid == SelfPid || (IgnorePid != 0 && pid == IgnorePid); }

        static bool TokenElevated(IntPtr proc)
        {
            IntPtr tok;
            if (!N.OpenProcessToken(proc, N.TOKEN_QUERY, out tok)) return false;
            try
            {
                int elev, len;
                if (N.GetTokenInformation(tok, 20 /* TokenElevation */, out elev, 4, out len)) return elev != 0;
                return false;
            }
            finally { N.CloseHandle(tok); }
        }

        static ProcInfo Proc(uint pid)
        {
            long now = Environment.TickCount;
            lock (procCache)
            {
                ProcInfo pi;
                if (procCache.TryGetValue(pid, out pi) && now - pi.At < 15000) return pi;
            }
            var info = new ProcInfo { Name = "", Elevated = false, At = now };
            IntPtr h = N.OpenProcess(N.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (h == IntPtr.Zero)
            {
                // Access denied: a protected or higher-integrity process we cannot drive.
                info.Elevated = !selfElevated;
            }
            else
            {
                try
                {
                    var sb = new StringBuilder(1024);
                    int size = sb.Capacity;
                    if (N.QueryFullProcessImageName(h, 0, sb, ref size))
                    {
                        string p = sb.ToString();
                        int slash = p.LastIndexOf('\\');
                        info.Name = (slash >= 0 ? p.Substring(slash + 1) : p).ToLowerInvariant();
                    }
                    if (!selfElevated)
                    {
                        IntPtr tok;
                        if (N.OpenProcessToken(h, N.TOKEN_QUERY, out tok))
                        {
                            int elev, len;
                            if (N.GetTokenInformation(tok, 20, out elev, 4, out len)) info.Elevated = elev != 0;
                            N.CloseHandle(tok);
                        }
                        else info.Elevated = true; // access denied => treat as elevated
                    }
                }
                finally { N.CloseHandle(h); }
            }
            lock (procCache) { procCache[pid] = info; }
            return info;
        }

        public static string ProcessName(uint pid) { return Proc(pid).Name; }
        public static bool PidElevated(uint pid) { return Proc(pid).Elevated; }

        public static bool WindowElevated(IntPtr h)
        {
            if (h == IntPtr.Zero) return false;
            return Proc(N.Pid(h)).Elevated;
        }

        /// The pid that really owns the window's content (UWP apps live in a CoreWindow inside ApplicationFrameHost).
        static uint ContentPid(IntPtr h, uint pid, ref string proc)
        {
            if (proc == "applicationframehost.exe")
            {
                IntPtr core = N.FindWindowEx(h, IntPtr.Zero, "Windows.UI.Core.CoreWindow", null);
                if (core != IntPtr.Zero)
                {
                    uint cp = N.Pid(core);
                    if (cp != 0 && cp != pid)
                    {
                        string n = ProcessName(cp);
                        if (n.Length > 0) { proc = n; return cp; }
                    }
                }
            }
            return pid;
        }

        public static bool IsUserWindow(IntPtr h, out string title)
        {
            title = null;
            if (!N.IsWindowVisible(h)) return false;
            long ex = N.GetWindowLongPtr(h, N.GWL_EXSTYLE).ToInt64();
            if ((ex & N.WS_EX_TOOLWINDOW) != 0 && (ex & N.WS_EX_APPWINDOW) == 0) return false;
            if (N.GetWindowTextLength(h) <= 0) return false;
            if (N.IsCloaked(h)) return false;
            title = N.WindowText(h);
            if (title.Length == 0) return false;
            return true;
        }

        public static WinRec Describe(IntPtr h, IntPtr fg)
        {
            var w = new WinRec();
            w.Hwnd = h;
            w.Title = N.WindowText(h);
            w.Class = N.ClassName(h);
            uint pid = N.Pid(h);
            string proc = ProcessName(pid);
            pid = ContentPid(h, pid, ref proc);
            w.Pid = pid;
            w.Process = proc;
            w.Minimized = N.IsIconic(h);
            w.Rect = R.FromRECT(N.FrameBounds(h));
            w.Foreground = h == fg;
            w.Elevated = PidElevated(N.Pid(h)) || PidElevated(pid);
            return w;
        }

        /// Visible, titled, non-cloaked top-level windows in z-order (front first), excluding Groot's own.
        public static List<WinRec> List()
        {
            var hwnds = new List<IntPtr>();
            N.EnumWindows(delegate (IntPtr h, IntPtr l) { hwnds.Add(h); return true; }, IntPtr.Zero);
            IntPtr fg = EffectiveForeground();
            var list = new List<WinRec>();
            foreach (var h in hwnds)
            {
                string title;
                if (!IsUserWindow(h, out title)) continue;
                uint pid = N.Pid(h);
                if (IsSelf(pid)) continue;
                string cls = N.ClassName(h);
                if (cls == "Progman" || cls == "WorkerW") continue;
                // Transient flyout hosts (WinUI menus etc.) are not windows the user thinks of.
                if (title == "Pop-upHost" || cls.IndexOf("Popup", StringComparison.OrdinalIgnoreCase) >= 0) continue;
                list.Add(Describe(h, fg));
            }
            return list;
        }

        /// All visible top-level hwnds (no filtering beyond visibility/cloaking) in z-order.
        public static List<IntPtr> ZOrder()
        {
            var hwnds = new List<IntPtr>();
            N.EnumWindows(delegate (IntPtr h, IntPtr l)
            {
                if (N.IsWindowVisible(h) && !N.IsCloaked(h)) hwnds.Add(h);
                return true;
            }, IntPtr.Zero);
            return hwnds;
        }

        /// The foreground window, skipping Groot's own windows (its bar may hold focus while the user
        /// types a request): then the front-most real user window is the target.
        public static IntPtr EffectiveForeground()
        {
            IntPtr fg = N.GetForegroundWindow();
            if (fg != IntPtr.Zero)
            {
                IntPtr root = N.GetAncestor(fg, N.GA_ROOT);
                if (root != IntPtr.Zero) fg = root;
                if (!IsSelf(N.Pid(fg))) return fg;
            }
            IntPtr found = IntPtr.Zero;
            N.EnumWindows(delegate (IntPtr h, IntPtr l)
            {
                string title;
                if (!IsUserWindow(h, out title)) return true;
                if (IsSelf(N.Pid(h))) return true;
                if (N.IsIconic(h)) return true;
                string cls = N.ClassName(h);
                if (cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd") return true;
                found = h;
                return false;
            }, IntPtr.Zero);
            return found != IntPtr.Zero ? found : fg;
        }

        public static bool ForegroundIsSelf()
        {
            IntPtr fg = N.GetForegroundWindow();
            return fg != IntPtr.Zero && IsSelf(N.Pid(fg));
        }

        public static IntPtr Find(string match)
        {
            if (string.IsNullOrEmpty(match)) return IntPtr.Zero;
            string m = match.Trim().ToLowerInvariant();
            string mExe = m.EndsWith(".exe") ? m : m + ".exe";
            var list = List();
            // 1) exact process name, 2) exact title, 3) title substring, 4) process substring.
            foreach (var w in list) if (w.Process == mExe || w.Process == m) return w.Hwnd;
            foreach (var w in list) if (w.Title.ToLowerInvariant() == m) return w.Hwnd;
            foreach (var w in list) if (w.Title.ToLowerInvariant().Contains(m)) return w.Hwnd;
            foreach (var w in list) if (w.Process.Contains(m)) return w.Hwnd;
            return IntPtr.Zero;
        }

        static bool IsForeground(IntPtr target)
        {
            IntPtr fg = N.GetForegroundWindow();
            if (fg == target) return true;
            if (fg == IntPtr.Zero) return false;
            // A dialog owned by the target (or the target's root) counts as success too.
            if (N.GetAncestor(fg, N.GA_ROOT) == target) return true;
            if (N.GetAncestor(fg, N.GA_ROOTOWNER) == target) return true;
            return false;
        }

        static void WaitForeground(IntPtr target, int ms)
        {
            double end = Clock.Ms + ms;
            while (Clock.Ms < end)
            {
                if (IsForeground(target)) return;
                Thread.Sleep(5);
            }
        }

        /// Brings `h` to the foreground despite the foreground lock. Returns a note on how it worked.
        public static bool Focus(IntPtr h, out string how)
        {
            how = "";
            if (!N.IsWindow(h)) { how = "window gone"; return false; }
            if (N.IsIconic(h))
            {
                N.ShowWindow(h, N.SW_RESTORE);
            }
            if (IsForeground(h)) { how = "already foreground"; return true; }

            // 1) plain request (works when we or our parent own the last input).
            N.SetForegroundWindow(h);
            WaitForeground(h, 40);
            if (IsForeground(h)) { how = "SetForegroundWindow"; return true; }

            // 2) inject a harmless unassigned key so this process owns the last input event, then retry.
            Input.TapUnassignedKey();
            N.SetForegroundWindow(h);
            WaitForeground(h, 60);
            if (IsForeground(h)) { how = "input-unlock"; return true; }

            // 3) attach to the current foreground thread's input queue.
            IntPtr fg = N.GetForegroundWindow();
            uint dummy;
            uint fgThread = fg != IntPtr.Zero ? N.GetWindowThreadProcessId(fg, out dummy) : 0;
            uint me = N.GetCurrentThreadId();
            uint targetThread = N.GetWindowThreadProcessId(h, out dummy);
            bool a1 = false, a2 = false;
            try
            {
                if (fgThread != 0 && fgThread != me) a1 = N.AttachThreadInput(me, fgThread, true);
                if (targetThread != 0 && targetThread != me && targetThread != fgThread) a2 = N.AttachThreadInput(me, targetThread, true);
                N.BringWindowToTop(h);
                N.SetForegroundWindow(h);
            }
            finally
            {
                if (a1) N.AttachThreadInput(me, fgThread, false);
                if (a2) N.AttachThreadInput(me, targetThread, false);
            }
            WaitForeground(h, 80);
            if (IsForeground(h)) { how = "AttachThreadInput"; return true; }

            // 4) last resort.
            N.SwitchToThisWindow(h, true);
            WaitForeground(h, 150);
            if (IsForeground(h)) { how = "SwitchToThisWindow"; return true; }
            how = "Windows refused to change the foreground window";
            return false;
        }

        public static IntPtr MonitorOf(IntPtr h)
        {
            return N.MonitorFromWindow(h, N.MONITOR_DEFAULTTONEAREST);
        }

        public static R MonitorRect(IntPtr mon, bool work)
        {
            var mi = new MONITORINFO();
            mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
            if (!N.GetMonitorInfo(mon, ref mi)) return VirtualScreen();
            return R.FromRECT(work ? mi.rcWork : mi.rcMonitor);
        }

        public static double MonitorScale(IntPtr mon)
        {
            try
            {
                uint dx, dy;
                if (N.GetDpiForMonitor(mon, 0, out dx, out dy) == 0 && dx > 0) return Math.Round(dx / 96.0, 3);
            }
            catch { }
            return 1;
        }

        public static R VirtualScreen()
        {
            return new R(N.GetSystemMetrics(N.SM_XVIRTUALSCREEN), N.GetSystemMetrics(N.SM_YVIRTUALSCREEN),
                N.GetSystemMetrics(N.SM_CXVIRTUALSCREEN), N.GetSystemMetrics(N.SM_CYVIRTUALSCREEN));
        }

        public static string Op(string op, IntPtr h)
        {
            switch (op)
            {
                case "minimize": N.ShowWindowAsync(h, N.SW_MINIMIZE); return "minimized";
                case "maximize": N.ShowWindowAsync(h, N.SW_MAXIMIZE); return "maximized";
                case "restore": N.ShowWindowAsync(h, N.SW_RESTORE); return "restored";
                case "close": N.PostMessage(h, N.WM_CLOSE, IntPtr.Zero, IntPtr.Zero); return "close requested";
                case "snapLeft":
                case "snapRight":
                    {
                        if (N.IsIconic(h) || N.IsZoomed(h)) { N.ShowWindow(h, N.SW_RESTORE); }
                        R work = MonitorRect(MonitorOf(h), true);
                        int half = work.W / 2;
                        R target = op == "snapLeft" ? new R(work.X, work.Y, half, work.H) : new R(work.X + work.W - half, work.Y, half, work.H);
                        // Compensate for invisible resize borders (window rect vs. visible frame).
                        RECT wr; N.GetWindowRect(h, out wr);
                        RECT fb = N.FrameBounds(h);
                        int l = fb.Left - wr.Left, t = fb.Top - wr.Top, r = wr.Right - fb.Right, b = wr.Bottom - fb.Bottom;
                        N.SetWindowPos(h, IntPtr.Zero, target.X - l, target.Y - t, target.W + l + r, target.H + t + b, N.SWP_NOZORDER | N.SWP_NOACTIVATE);
                        return op == "snapLeft" ? "snapped left" : "snapped right";
                    }
            }
            throw new OpException("invalid", "unknown window op '" + op + "'");
        }
    }
}
