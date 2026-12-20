// User-input watch (low-level hooks), foreground-change events, and text-to-speech.
using System;
using System.Runtime.InteropServices;
using System.Speech.Synthesis;
using System.Threading;

namespace Groot
{
    static class Hooks
    {
        const uint MSG_ARM = N.WM_APP + 1, MSG_DISARM = N.WM_APP + 2, MSG_QUIT = N.WM_APP + 3;
        static uint threadId;
        static IntPtr kbHook = IntPtr.Zero, msHook = IntPtr.Zero, fgHook = IntPtr.Zero;
        // Delegates must stay referenced for as long as the hooks are installed.
        static readonly HookProc kbProc = KbProc;
        static readonly HookProc msProc = MsProc;
        static readonly WinEventProc fgProc = FgProc;

        static volatile bool armed;
        // Written by hook procs (lock-free), read by the emitter thread.
        static int lastKeyTick, lastMouseTick, keySeq, mouseSeq, escSeq;
        static volatile bool escHeld;
        static int anchorX, anchorY;
        static IntPtr lastFg;
        static int fgSeq;
        static readonly AutoResetEvent wake = new AutoResetEvent(false);

        public static void Start()
        {
            var ready = new ManualResetEvent(false);
            var t = new Thread(delegate ()
            {
                MSG msg;
                N.PeekMessage(out msg, IntPtr.Zero, 0, 0, 0); // create the message queue
                threadId = N.GetCurrentThreadId();
                // The keyboard hook is always installed (a pass-through that only records): real Esc
                // presses are reported even while the general watch is disarmed ("Esc twice stops").
                kbHook = N.SetWindowsHookEx(N.WH_KEYBOARD_LL, kbProc, N.GetModuleHandle(null), 0);
                if (kbHook == IntPtr.Zero) Log.W("keyboard hook failed: " + Marshal.GetLastWin32Error());
                fgHook = N.SetWinEventHook(N.EVENT_SYSTEM_FOREGROUND, N.EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, fgProc, 0, 0, N.WINEVENT_OUTOFCONTEXT | N.WINEVENT_SKIPOWNPROCESS);
                ready.Set();
                while (N.GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
                {
                    if (msg.hwnd == IntPtr.Zero && msg.message == MSG_ARM) { Install(); continue; }
                    if (msg.hwnd == IntPtr.Zero && msg.message == MSG_DISARM) { Uninstall(); continue; }
                    if (msg.hwnd == IntPtr.Zero && msg.message == MSG_QUIT) break;
                    N.TranslateMessage(ref msg);
                    N.DispatchMessage(ref msg);
                }
                Uninstall();
                if (kbHook != IntPtr.Zero) { N.UnhookWindowsHookEx(kbHook); kbHook = IntPtr.Zero; }
                if (fgHook != IntPtr.Zero) N.UnhookWinEvent(fgHook);
            });
            t.IsBackground = true;
            t.Name = "hooks";
            t.Start();
            ready.WaitOne(2000);
            var emitter = new Thread(EmitLoop);
            emitter.IsBackground = true;
            emitter.Name = "events";
            emitter.Start();
        }

        static void Install()
        {
            IntPtr mod = N.GetModuleHandle(null);
            POINT p;
            if (N.GetCursorPos(out p)) { anchorX = p.X; anchorY = p.Y; }
            if (msHook == IntPtr.Zero) msHook = N.SetWindowsHookEx(N.WH_MOUSE_LL, msProc, mod, 0);
            if (msHook == IntPtr.Zero) Log.W("SetWindowsHookEx failed: " + Marshal.GetLastWin32Error());
        }

        static void Uninstall()
        {
            if (msHook != IntPtr.Zero) { N.UnhookWindowsHookEx(msHook); msHook = IntPtr.Zero; }
        }

        public static void SetArmed(bool on)
        {
            armed = on;
            if (threadId != 0) N.PostThreadMessage(threadId, on ? MSG_ARM : MSG_DISARM, IntPtr.Zero, IntPtr.Zero);
            wake.Set();
        }

        public static void Stop()
        {
            armed = false;
            if (threadId != 0) N.PostThreadMessage(threadId, MSG_QUIT, IntPtr.Zero, IntPtr.Zero);
        }

        // Hook procedures: record and return. No allocation, no locks, no I/O.
        static IntPtr KbProc(int code, IntPtr w, IntPtr l)
        {
            if (code >= 0)
            {
                int flags = Marshal.ReadInt32(l, 8);
                if ((flags & 0x10) == 0) // !LLKHF_INJECTED: never report our own Esc
                {
                    uint msg = (uint)w.ToInt64();
                    if (Marshal.ReadInt32(l, 0) == 0x1B) // VK_ESCAPE
                    {
                        bool down = msg == 0x100 || msg == 0x104;
                        if (down && !escHeld) Interlocked.Increment(ref escSeq); // ignore auto-repeat
                        escHeld = down;
                    }
                    if (armed)
                    {
                        lastKeyTick = Environment.TickCount;
                        Interlocked.Increment(ref keySeq);
                    }
                }
            }
            return N.CallNextHookEx(kbHook, code, w, l);
        }

        static IntPtr MsProc(int code, IntPtr w, IntPtr l)
        {
            if (code >= 0 && armed)
            {
                int x = Marshal.ReadInt32(l, 0), y = Marshal.ReadInt32(l, 4);
                int flags = Marshal.ReadInt32(l, 12);
                bool injected = (flags & 0x01) != 0; // LLMHF_INJECTED
                if ((uint)w.ToInt64() == N.WM_MOUSEMOVE)
                {
                    if (injected) { anchorX = x; anchorY = y; }
                    else
                    {
                        int dx = x - anchorX, dy = y - anchorY;
                        if (dx * dx + dy * dy >= 36) // ignore jitter under ~6 px
                        {
                            anchorX = x; anchorY = y;
                            lastMouseTick = Environment.TickCount;
                            Interlocked.Increment(ref mouseSeq);
                        }
                    }
                }
                else if (!injected)
                {
                    lastMouseTick = Environment.TickCount;
                    Interlocked.Increment(ref mouseSeq);
                }
            }
            return N.CallNextHookEx(msHook, code, w, l);
        }

        static void FgProc(IntPtr hook, uint evt, IntPtr hwnd, int idObject, int idChild, uint thread, uint time)
        {
            lastFg = hwnd;
            Interlocked.Increment(ref fgSeq);
            wake.Set();
        }

        static void EmitLoop()
        {
            int seenKey = 0, seenMouse = 0, seenFg = 0, seenEsc = 0;
            long lastKeyEmit = 0, lastMouseEmit = 0;
            IntPtr lastReported = IntPtr.Zero;
            while (true)
            {
                try
                {
                    wake.WaitOne(25);
                    long now = Clock.EpochMs;
                    int es = Volatile.Read(ref escSeq);
                    if (es != seenEsc)
                    {
                        // Every real Esc press is reported (no throttle): the shell counts double presses.
                        seenEsc = es;
                        var e = new JObj(); e["event"] = "userInput"; e["kind"] = "key"; e["at"] = now; e["key"] = "esc";
                        Program.Emit(e);
                        if (armed) { seenKey = Volatile.Read(ref keySeq); lastKeyEmit = now; }
                    }
                    if (armed)
                    {
                        int ks = Volatile.Read(ref keySeq), ms = Volatile.Read(ref mouseSeq);
                        if (ks != seenKey && now - lastKeyEmit >= 100)
                        {
                            seenKey = ks; lastKeyEmit = now;
                            var e = new JObj(); e["event"] = "userInput"; e["kind"] = "key"; e["at"] = now;
                            Program.Emit(e);
                        }
                        if (ms != seenMouse && now - lastMouseEmit >= 100)
                        {
                            seenMouse = ms; lastMouseEmit = now;
                            var e = new JObj(); e["event"] = "userInput"; e["kind"] = "mouse"; e["at"] = now;
                            Program.Emit(e);
                        }
                    }
                    else { seenKey = Volatile.Read(ref keySeq); seenMouse = Volatile.Read(ref mouseSeq); }
                    int fs = Volatile.Read(ref fgSeq);
                    if (fs != seenFg)
                    {
                        seenFg = fs;
                        IntPtr h = lastFg;
                        if (h != IntPtr.Zero) { IntPtr root = N.GetAncestor(h, N.GA_ROOT); if (root != IntPtr.Zero) h = root; }
                        if (h != lastReported && (h == IntPtr.Zero || !Win.IsSelf(N.Pid(h))))
                        {
                            lastReported = h;
                            var e = new JObj();
                            e["event"] = "foreground";
                            e["window"] = h == IntPtr.Zero ? null : Win.Describe(h, h).ToJson();
                            if (h == IntPtr.Zero) Program.EmitRaw("{\"event\":\"foreground\",\"window\":null}");
                            else Program.Emit(e);
                        }
                    }
                }
                catch (Exception ex) { Log.W("event loop: " + ex.Message); }
            }
        }
    }

    static class Tts
    {
        static SpeechSynthesizer synth;
        static Prompt current;
        static readonly object gate = new object();

        static SpeechSynthesizer Synth()
        {
            if (synth != null) return synth;
            synth = new SpeechSynthesizer();
            synth.SetOutputToDefaultAudioDevice();
            synth.SpeakCompleted += delegate (object s, SpeakCompletedEventArgs e)
            {
                bool isCurrent;
                lock (gate) { isCurrent = e.Prompt == current; if (isCurrent) current = null; }
                if (isCurrent) Program.EmitRaw("{\"event\":\"speechDone\"}");
            };
            return synth;
        }

        /// rate: a speed multiplier (1 = normal, 0.5 slower, 2 faster); values outside 0.1..10
        /// are treated as the native -10..10 scale.
        public static void Speak(string text, double rate)
        {
            var started = new ManualResetEvent(false);
            EventHandler<SpeakStartedEventArgs> onStart = delegate { started.Set(); };
            lock (gate)
            {
                var s = Synth();
                s.SpeakAsyncCancelAll();
                int r = 0;
                if (!double.IsNaN(rate))
                {
                    if (rate > 0.1 && rate <= 10) r = (int)Math.Round(Math.Log(rate) / Math.Log(3) * 10);
                    else r = (int)Math.Round(rate);
                }
                s.Rate = Math.Max(-10, Math.Min(10, r));
                s.SpeakStarted += onStart;
                current = s.SpeakAsync(text ?? "");
            }
            started.WaitOne(1500);
            lock (gate) { synth.SpeakStarted -= onStart; }
        }

        public static void Stop()
        {
            lock (gate)
            {
                if (synth != null) synth.SpeakAsyncCancelAll();
            }
        }
    }
}
