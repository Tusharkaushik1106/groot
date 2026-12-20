// Start-menu app list (shell:AppsFolder), fuzzy name matching and launching.
using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace Groot
{
    sealed class AppRec
    {
        public string Name;
        public string ParsingName; // AUMID or known-folder path
        public string Norm;
        public string[] Words;
        public string Target;
    }

    static class Apps
    {
        static List<AppRec> apps;
        static readonly ManualResetEvent ready = new ManualResetEvent(false);
        static int started;
        public static double BuildMs;

        static object Invoke(object target, string name, BindingFlags kind, params object[] args)
        {
            return target.GetType().InvokeMember(name, kind, null, target, args);
        }

        public static string Normalize(string s)
        {
            var sb = new StringBuilder(s.Length);
            bool space = true;
            foreach (char ch in s.ToLowerInvariant())
            {
                if (char.IsLetterOrDigit(ch)) { sb.Append(ch); space = false; }
                else if (!space && (char.IsWhiteSpace(ch) || ch == '-' || ch == '_' || ch == '.' || ch == '/' || ch == '(' || ch == ')' || ch == ':' || ch == ','))
                {
                    sb.Append(' '); space = true;
                }
            }
            return sb.ToString().Trim();
        }

        /// Starts building the list in the background (idempotent).
        public static void Prefetch()
        {
            if (Interlocked.Exchange(ref started, 1) == 1) return;
            var t = new Thread(Build);
            t.IsBackground = true;
            t.Name = "apps";
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
        }

        static void Build()
        {
            double t0 = Clock.Ms;
            var list = new List<AppRec>();
            try
            {
                Type st = Type.GetTypeFromProgID("Shell.Application");
                object shell = Activator.CreateInstance(st);
                object folder = Invoke(shell, "NameSpace", BindingFlags.InvokeMethod, "shell:AppsFolder");
                object items = Invoke(folder, "Items", BindingFlags.InvokeMethod);
                int count = (int)Invoke(items, "Count", BindingFlags.GetProperty);
                var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                for (int i = 0; i < count; i++)
                {
                    try
                    {
                        object item = Invoke(items, "Item", BindingFlags.InvokeMethod, i);
                        string name = (Invoke(item, "Name", BindingFlags.GetProperty) as string) ?? "";
                        string path = (Invoke(item, "Path", BindingFlags.GetProperty) as string) ?? "";
                        Marshal.ReleaseComObject(item);
                        if (name.Length == 0 || path.Length == 0) continue;
                        if (!seen.Add(name + "|" + path)) continue;
                        var a = new AppRec { Name = name, ParsingName = path, Norm = Normalize(name) };
                        a.Words = a.Norm.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
                        list.Add(a);
                    }
                    catch { }
                }
                Marshal.ReleaseComObject(items);
                Marshal.ReleaseComObject(folder);
                Marshal.ReleaseComObject(shell);
            }
            catch (Exception e) { Log.W("AppsFolder enumeration failed: " + e.Message); }
            // Display-name targets when unique, else the unambiguous shell path.
            var nameCount = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
            foreach (var a in list) { int c; nameCount.TryGetValue(a.Name, out c); nameCount[a.Name] = c + 1; }
            foreach (var a in list) a.Target = nameCount[a.Name] == 1 ? a.Name : "shell:AppsFolder\\" + a.ParsingName;
            list.Sort(delegate (AppRec x, AppRec y) { return string.Compare(x.Name, y.Name, StringComparison.OrdinalIgnoreCase); });
            apps = list;
            BuildMs = Clock.Ms - t0;
            Log.W("app list: " + list.Count + " apps in " + (int)BuildMs + " ms");
            ready.Set();
        }

        public static List<AppRec> Get(int waitMs)
        {
            Prefetch();
            if (!ready.WaitOne(waitMs)) throw new OpException("timeout", "app list is still loading");
            return apps;
        }

        static bool Junk(AppRec a)
        {
            string n = a.Norm;
            return n.StartsWith("uninstall") || n.Contains(" uninstall") || n.Contains("readme") || n.Contains("documentation")
                || n.Contains("release notes") || n.Contains("module docs") || n.EndsWith(" help") || n.Contains("website") || n.Contains("license");
        }

        /// exact > prefix > word-prefix > substring; ties prefer shorter names; junk entries are demoted.
        public static AppRec Match(string query, out int score)
        {
            score = 0;
            string q = Normalize(query);
            if (q.Length == 0) return null;
            string[] qw = q.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
            string qJoined = q.Replace(" ", "");
            AppRec best = null;
            int bestScore = 0;
            foreach (var a in Get(10000))
            {
                int s = 0;
                if (a.Norm == q || a.Norm.Replace(" ", "") == qJoined) s = 100;
                else if (a.Norm.StartsWith(q)) s = 80;
                else
                {
                    // every query word is a prefix of some name word, in order
                    int wi = 0;
                    foreach (var w in a.Words) { if (wi < qw.Length && w.StartsWith(qw[wi])) wi++; }
                    if (wi == qw.Length) s = 60;
                    else if (a.Norm.Contains(q) || a.Norm.Replace(" ", "").Contains(qJoined)) s = 40;
                }
                if (s == 0) continue;
                if (Junk(a)) s -= 30;
                if (s > bestScore || (s == bestScore && best != null && a.Name.Length < best.Name.Length))
                {
                    best = a; bestScore = s;
                }
            }
            score = bestScore;
            return bestScore > 0 ? best : null;
        }

        static bool LooksLikeUri(string t)
        {
            int colon = t.IndexOf(':');
            if (colon < 2) return false; // "C:\..." is a path
            for (int i = 0; i < colon; i++)
            {
                char c = t[i];
                if (!(char.IsLetterOrDigit(c) || c == '-' || c == '+' || c == '.')) return false;
            }
            return true;
        }

        static string FindExe(string name)
        {
            string n = name.Trim();
            if (n.IndexOfAny(new[] { ' ', '\\', '/' }) >= 0 && !n.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) return null;
            string exe = n.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? n : n + ".exe";
            var sb = new StringBuilder(1024);
            if (N.SearchPath(null, exe, null, sb.Capacity, sb, IntPtr.Zero) > 0) return sb.ToString();
            try
            {
                using (var k = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\" + exe))
                {
                    if (k != null) { string p = k.GetValue("") as string; if (!string.IsNullOrEmpty(p)) return p.Trim('"'); }
                }
                using (var k = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\" + exe))
                {
                    if (k != null) { string p = k.GetValue("") as string; if (!string.IsNullOrEmpty(p)) return p.Trim('"'); }
                }
            }
            catch { }
            return null;
        }

        static string Exec(string file, string args, out uint pid)
        {
            return Exec(file, args, 6000, out pid);
        }

        /// ShellExecuteEx on the shell worker. Returns "ok", or "pending" when the call has not returned
        /// within waitMs (it keeps running; activation of AppsFolder items routinely takes ~1 s).
        static string Exec(string file, string args, int waitMs, out uint pid)
        {
            pid = 0;
            var info = new SHELLEXECUTEINFO();
            info.cbSize = Marshal.SizeOf(typeof(SHELLEXECUTEINFO));
            // No SEE_MASK_NOASYNC: the shell worker thread stays alive, so async activation is safe.
            info.fMask = N.SEE_MASK_NOCLOSEPROCESS | N.SEE_MASK_FLAG_NO_UI;
            info.lpVerb = "open";
            info.lpFile = file;
            info.lpParameters = string.IsNullOrEmpty(args) ? null : args;
            info.nShow = N.SW_SHOWNORMAL;
            uint localPid = 0;
            string error = null;
            bool done = Workers.Shell.Run(delegate
            {
                if (!N.ShellExecuteEx(ref info))
                {
                    int err = Marshal.GetLastWin32Error();
                    error = err == 2 || err == 3 ? "not found" : err == 1223 ? "cancelled by the user" : "error " + err;
                    return;
                }
                if (info.hProcess != IntPtr.Zero)
                {
                    localPid = N.GetProcessId(info.hProcess);
                    N.CloseHandle(info.hProcess);
                }
            }, waitMs);
            if (!done) return "pending"; // still activating, or a UAC prompt is waiting for the user
            if (error != null) throw new OpException(error == "not found" ? "not_found" : "failed", "could not launch '" + file + "': " + error);
            pid = localPid;
            return "ok";
        }

        /// Launches an app name, path, URI or exe. Returns a human-readable note.
        public static string Launch(string target, string args)
        {
            if (string.IsNullOrEmpty(target) || target.Trim().Length == 0) throw new OpException("invalid", "launch needs a target");
            string t = target.Trim().Trim('"');
            uint pid;
            string st;
            // Allow whatever we start to take the foreground, and make sure its first window does come
            // to the front even when Windows' foreground lock would keep it behind.
            N.AllowSetForegroundWindow(-1);
            BringNewWindowForward();

            if (t.StartsWith("shell:", StringComparison.OrdinalIgnoreCase) || LooksLikeUri(t))
            {
                st = Exec(t, args, out pid);
                return Note("opened " + t, st, pid);
            }
            string expanded = Environment.ExpandEnvironmentVariables(t);
            if ((expanded.IndexOf('\\') >= 0 || expanded.IndexOf('/') >= 0) && (File.Exists(expanded) || Directory.Exists(expanded)))
            {
                st = Exec(expanded, args, out pid);
                return Note("opened " + expanded, st, pid);
            }
            int score;
            AppRec app = null;
            try { app = Match(t, out score); } catch (OpException) { score = 0; }
            string exe = null;
            if (app == null || score < 60) exe = FindExe(t);
            if (app != null && (score >= 60 || exe == null))
            {
                // Resolved from the Start menu list, so "not found" is unlikely: do not block the step on
                // the ~1 s shell activation. Use waitStable{untilWindow} to wait for the window.
                st = Exec("shell:AppsFolder\\" + app.ParsingName, args, 250, out pid);
                if (st == "pending") return "launching " + app.Name;
                return Note("launched " + app.Name, st, pid);
            }
            if (exe != null)
            {
                st = Exec(exe, args, out pid);
                return Note("launched " + Path.GetFileName(exe), st, pid);
            }
            // Let the shell try (handles things like "calc", registered protocols, etc.).
            st = Exec(t, args, out pid);
            return Note("launched " + t, st, pid);
        }

        /// For up to 6 s after a launch: when a new top-level window appears and the foreground is still
        /// what it was at launch time (the user has not switched away), bring that window to the front.
        /// Apps that reuse an existing window bring it forward themselves; then the foreground changes
        /// and this watcher simply stops.
        static void BringNewWindowForward()
        {
            var before = new HashSet<IntPtr>(Win.ZOrder());
            IntPtr fgBefore = N.GetForegroundWindow();
            var t = new Thread(delegate ()
            {
                try
                {
                    double end = Clock.Ms + 6000;
                    while (Clock.Ms < end)
                    {
                        Thread.Sleep(30);
                        IntPtr fg = N.GetForegroundWindow();
                        if (fg != fgBefore && !Win.IsSelf(N.Pid(fg))) return; // something new is in front already
                        IntPtr found = IntPtr.Zero;
                        foreach (var h in Win.ZOrder())
                        {
                            if (before.Contains(h)) continue;
                            string title;
                            if (!Win.IsUserWindow(h, out title) || Win.IsSelf(N.Pid(h))) continue;
                            found = h;
                            break;
                        }
                        if (found == IntPtr.Zero) continue;
                        string how;
                        bool ok = Win.Focus(found, out how);
                        Log.W("launch: brought '" + N.WindowText(found) + "' forward: " + (ok ? how : "failed (" + how + ")"));
                        return;
                    }
                }
                catch (Exception e) { Log.W("launch focus watcher: " + e.Message); }
            });
            t.IsBackground = true;
            t.Name = "launch-focus";
            t.Start();
        }

        static string Note(string what, string status, uint pid)
        {
            if (status == "pending") return what + " (still starting; a permission prompt may be waiting)";
            return pid != 0 ? what + " (pid " + pid + ")" : what;
        }
    }
}
