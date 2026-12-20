// Groot native helper: JSON lines over stdio.
//   request:  {"id":1,"op":"snapshot",...}
//   reply:    {"id":1,"ok":true,"result":...} | {"id":1,"ok":false,"error":"...","code":"..."}
//   event:    {"event":"userInput",...}
// Nothing but protocol lines is ever written to stdout; diagnostics go to stderr.
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading;

namespace Groot
{
    static class Program
    {
        public const string Version = "1.0.0";
        static Stream stdout;
        static readonly object outLock = new object();
        static readonly UTF8Encoding utf8 = new UTF8Encoding(false);
        static int inflight;

        [MTAThread]
        static int Main(string[] args)
        {
            Log.Init();
            Log.W("start");
            try { N.SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { } // PerMonitorV2 (manifest also declares it)
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--ignore-pid" && i + 1 < args.Length)
                {
                    uint p;
                    if (uint.TryParse(args[i + 1], out p)) Win.IgnorePid = p;
                    i++;
                }
            }
            AppDomain.CurrentDomain.UnhandledException += delegate (object s, UnhandledExceptionEventArgs e)
            {
                Log.W("unhandled: " + e.ExceptionObject);
                try { Input.ReleaseAll(); } catch { }
            };
            stdout = Console.OpenStandardOutput();
            Win.Init();
            ThreadPool.SetMinThreads(16, 8);
            Hooks.Start();
            // Warm everything that has a first-use cost, off the request path.
            ThreadPool.QueueUserWorkItem(delegate { Apps.Prefetch(); });
            ThreadPool.QueueUserWorkItem(delegate { Uia.Warm(); });
            ThreadPool.QueueUserWorkItem(delegate
            {
                try { Capture.Grab(new R(0, 0, 64, 64), 32, 50); } catch (Exception e) { Log.W("capture warmup: " + e.Message); }
            });

            Log.W("ready for requests");
            var stdin = new StreamReader(Console.OpenStandardInput(), utf8, false, 1 << 16);
            string line;
            try
            {
                while ((line = stdin.ReadLine()) != null)
                {
                    if (line.Length == 0) continue;
                    Dispatch(line);
                }
            }
            catch (Exception e) { Log.W("stdin: " + e.Message); }
            Shutdown();
            return 0;
        }

        static void Shutdown()
        {
            try { Input.ReleaseAll(); } catch { }
            try { Hooks.Stop(); } catch { }
            try { Tts.Stop(); } catch { }
            Environment.Exit(0);
        }

        public static void EmitRaw(string json)
        {
            byte[] bytes = utf8.GetBytes(json + "\n");
            lock (outLock)
            {
                try { stdout.Write(bytes, 0, bytes.Length); stdout.Flush(); }
                catch (Exception e) { Log.W("stdout write failed: " + e.Message); }
            }
        }

        public static void Emit(JObj o) { EmitRaw(Json.Serialize(o)); }

        sealed class Ctx
        {
            public object Id;
            public int Done;
            public Timer Watchdog;
            public string Op;

            public void Reply(object result)
            {
                if (Interlocked.Exchange(ref Done, 1) == 1) return;
                if (Watchdog != null) Watchdog.Dispose();
                var sb = new StringBuilder(256);
                sb.Append("{\"id\":");
                Json.Write(sb, Id);
                sb.Append(",\"ok\":true,\"result\":");
                Json.Write(sb, result);
                sb.Append('}');
                EmitRaw(sb.ToString());
            }

            public void Fail(string code, string error)
            {
                if (Interlocked.Exchange(ref Done, 1) == 1) return;
                if (Watchdog != null) Watchdog.Dispose();
                var sb = new StringBuilder(128);
                sb.Append("{\"id\":");
                Json.Write(sb, Id);
                sb.Append(",\"ok\":false,\"error\":");
                Json.WriteString(sb, error ?? "error");
                sb.Append(",\"code\":");
                Json.WriteString(sb, code ?? "failed");
                sb.Append('}');
                EmitRaw(sb.ToString());
            }
        }

        static void Dispatch(string line)
        {
            IDictionary<string, object> req;
            try { req = Json.Parse(line) as IDictionary<string, object>; }
            catch (Exception e) { Log.W("bad request line: " + e.Message); return; }
            if (req == null) { Log.W("request is not an object"); return; }
            var ctx = new Ctx { Id = Json.Get(req, "id"), Op = Json.Str(req, "op", "") };
            int budget = Budget(ctx.Op, req);
            if (budget > 0)
            {
                ctx.Watchdog = new Timer(delegate
                {
                    Log.W("watchdog: op '" + ctx.Op + "' exceeded " + budget + " ms");
                    ctx.Fail("timeout", "helper op '" + ctx.Op + "' did not finish within " + budget + " ms");
                }, null, budget, Timeout.Infinite);
            }
            ThreadPool.QueueUserWorkItem(delegate
            {
                Interlocked.Increment(ref inflight);
                try { ctx.Reply(Handle(ctx.Op, req)); }
                catch (OpException e) { ctx.Fail(e.Code, e.Message); }
                catch (Exception e)
                {
                    Log.W("op '" + ctx.Op + "' crashed: " + e);
                    ctx.Fail("failed", e.GetType().Name + ": " + e.Message);
                }
                finally { Interlocked.Decrement(ref inflight); }
            });
        }

        /// Watchdog budget per op (ms). The client has its own, slightly longer, timeouts.
        static int Budget(string op, IDictionary<string, object> req)
        {
            switch (op)
            {
                case "ping": return 3000;
                case "snapshot":
                    {
                        var tree = Json.Obj(req, "tree");
                        return 6000 + (tree != null ? Json.Int(tree, "timeoutMs", 1500) : 0);
                    }
                case "waitStable": return Json.Int(req, "timeoutMs", 3000) + 3000;
                case "act":
                    {
                        int total = 3000;
                        var steps = Json.Arr(req, "steps");
                        if (steps != null)
                        {
                            foreach (object o in steps)
                            {
                                var s = o as IDictionary<string, object>;
                                string t = Json.Str(s, "t", "");
                                if (t == "type") total += Json.Str(s, "text", "").Length * (Json.Int(s, "perCharMs", 0) + 1) + 4000;
                                else if (t == "wait") total += Json.Int(s, "ms", 0) + 500;
                                else if (t == "drag") total += Json.Int(s, "ms", 300) + 2000;
                                else if (t == "launch") total += 9000;
                                else total += 6000;
                            }
                        }
                        return total;
                    }
                case "listApps": return 30000;
                case "speak": return 8000;
                default: return 8000;
            }
        }

        static object Handle(string op, IDictionary<string, object> req)
        {
            switch (op)
            {
                case "ping":
                    {
                        var j = new JObj();
                        j["pong"] = true;
                        j["pid"] = (long)Win.SelfPid;
                        j["version"] = Version;
                        j["uiaAbandoned"] = Workers.Uia.Abandoned;
                        return j;
                    }
                case "snapshot": return Snap.Take(req);
                case "act": return Steps.RunAll(Json.Arr(req, "steps"));
                case "cancel": Steps.CancelSeq++; return true;
                case "waitStable": return Snap.WaitStable(req);
                case "windows":
                    {
                        var list = new List<object>();
                        foreach (var w in Win.List()) list.Add(w.ToJson());
                        return list;
                    }
                case "listApps":
                    {
                        var list = new List<object>();
                        foreach (var a in Apps.Get(25000))
                        {
                            var j = new JObj(); j["name"] = a.Name; j["target"] = a.Target;
                            list.Add(j);
                        }
                        return list;
                    }
                case "speak":
                    Tts.Speak(Json.Str(req, "text", ""), Json.Num(req, "rate", double.NaN));
                    return true;
                case "stopSpeaking":
                    Tts.Stop();
                    return true;
                case "watch":
                    Hooks.SetArmed(Json.Bool(req, "armed", false));
                    return true;
                case "foreground":
                    {
                        // The real foreground window (not skipping Groot's own), cheap.
                        IntPtr fg = N.GetForegroundWindow();
                        if (fg == IntPtr.Zero) return Json.Null;
                        IntPtr root = N.GetAncestor(fg, N.GA_ROOT);
                        return Win.Describe(root != IntPtr.Zero ? root : fg, root != IntPtr.Zero ? root : fg).ToJson();
                    }
                case "zorder":
                    {
                        // Diagnostics: every visible, uncloaked top-level window in z-order.
                        var list = new List<object>();
                        foreach (var h in Win.ZOrder())
                        {
                            var j = new JObj();
                            j["hwnd"] = h.ToInt64(); j["cls"] = N.ClassName(h); j["title"] = N.WindowText(h);
                            uint pid = N.Pid(h); j["pid"] = (long)pid; j["process"] = Win.ProcessName(pid);
                            j["rect"] = R.FromRECT(N.FrameBounds(h)).ToJson();
                            j["owner"] = N.GetWindow(h, N.GW_OWNER).ToInt64();
                            j["style"] = N.GetWindowLongPtr(h, N.GWL_STYLE).ToInt64().ToString("x");
                            j["exstyle"] = N.GetWindowLongPtr(h, N.GWL_EXSTYLE).ToInt64().ToString("x");
                            list.Add(j);
                        }
                        return list;
                    }
                case "benchCapture":
                    {
                        IntPtr fg = Win.EffectiveForeground();
                        return Capture.Bench(Win.MonitorRect(Win.MonitorOf(fg), false), Json.Int(req, "runs", 15));
                    }
                case "debugTree":
                    return Uia.DebugTree(new IntPtr(Json.Long(req, "hwnd", 0)), Json.Int(req, "maxNodes", 400), Json.Int(req, "maxDepth", 40), Json.Bool(req, "kick", true));
                case "quit":
                    ThreadPool.QueueUserWorkItem(delegate { Thread.Sleep(50); Shutdown(); });
                    return true;
            }
            throw new OpException("invalid", "unknown op '" + op + "'");
        }
    }
}
