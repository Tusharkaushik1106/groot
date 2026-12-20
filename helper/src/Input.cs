// SendInput-based mouse and keyboard injection, chord parsing, clipboard paste.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace Groot
{
    static class Input
    {
        /// Marker placed in dwExtraInfo of every event we inject.
        public static readonly IntPtr Marker = new IntPtr(0x47524F54); // "GROT"
        static readonly int cbInput = Marshal.SizeOf(typeof(INPUT));
        /// Keys we currently hold down (released on error/exit).
        static readonly HashSet<ushort> held = new HashSet<ushort>();

        static void Send(INPUT[] arr, int n)
        {
            if (n <= 0) return;
            INPUT[] a = arr;
            if (n != arr.Length) { a = new INPUT[n]; Array.Copy(arr, a, n); }
            uint sent = N.SendInput((uint)n, a, cbInput);
            if (sent != n)
            {
                int err = Marshal.GetLastWin32Error();
                throw new OpException(err == 5 ? "elevated" : "blocked",
                    "SendInput injected " + sent + "/" + n + " events (error " + err + ")" + (err == 5 ? ": the target window runs elevated" : ""));
            }
        }

        static INPUT Mouse(uint flags, int dx, int dy, uint data)
        {
            var i = new INPUT();
            i.type = N.INPUT_MOUSE;
            i.mi.dx = dx; i.mi.dy = dy; i.mi.mouseData = data; i.mi.dwFlags = flags; i.mi.dwExtraInfo = Marker;
            return i;
        }

        static bool IsExtended(ushort vk)
        {
            switch (vk)
            {
                case 0x21: case 0x22: case 0x23: case 0x24: // pgup pgdn end home
                case 0x25: case 0x26: case 0x27: case 0x28: // arrows
                case 0x2D: case 0x2E: // insert delete
                case 0x2C: // printscreen
                case 0x5B: case 0x5C: case 0x5D: // lwin rwin apps
                case 0x6F: // divide
                case 0x90: // numlock
                case 0xA3: case 0xA5: // rctrl ralt
                    return true;
            }
            return false;
        }

        static INPUT Key(ushort vk, bool up)
        {
            var i = new INPUT();
            i.type = N.INPUT_KEYBOARD;
            i.ki.wVk = vk;
            i.ki.wScan = (ushort)N.MapVirtualKey(vk, 0);
            i.ki.dwFlags = (up ? N.KEYEVENTF_KEYUP : 0) | (IsExtended(vk) ? N.KEYEVENTF_EXTENDEDKEY : 0);
            i.ki.dwExtraInfo = Marker;
            return i;
        }

        static INPUT Unicode(char c, bool up)
        {
            var i = new INPUT();
            i.type = N.INPUT_KEYBOARD;
            i.ki.wVk = 0;
            i.ki.wScan = c;
            i.ki.dwFlags = N.KEYEVENTF_UNICODE | (up ? N.KEYEVENTF_KEYUP : 0);
            i.ki.dwExtraInfo = Marker;
            return i;
        }

        // ---------------------------------------------------------------- mouse

        static void Abs(int x, int y, out int ax, out int ay)
        {
            R vs = Win.VirtualScreen();
            // Map the pixel to the 0..65535 virtual-desktop space, landing in the pixel's centre.
            ax = (int)Math.Round(((x - vs.X) + 0.5) * 65536.0 / vs.W);
            ay = (int)Math.Round(((y - vs.Y) + 0.5) * 65536.0 / vs.H);
            ax = Math.Max(0, Math.Min(65535, ax));
            ay = Math.Max(0, Math.Min(65535, ay));
        }

        public static void MoveTo(int x, int y)
        {
            int ax, ay;
            Abs(x, y, out ax, out ay);
            Send(new[] { Mouse(N.MOUSEEVENTF_MOVE | N.MOUSEEVENTF_ABSOLUTE | N.MOUSEEVENTF_VIRTUALDESK, ax, ay, 0) }, 1);
            // Absolute mapping can be off by a pixel under some scalings: correct if needed.
            POINT p;
            if (N.GetCursorPos(out p) && (p.X != x || p.Y != y)) N.SetCursorPos(x, y);
        }

        static void ButtonFlags(string button, out uint down, out uint up)
        {
            switch (button)
            {
                case "right": down = N.MOUSEEVENTF_RIGHTDOWN; up = N.MOUSEEVENTF_RIGHTUP; break;
                case "middle": down = N.MOUSEEVENTF_MIDDLEDOWN; up = N.MOUSEEVENTF_MIDDLEUP; break;
                case "left": case null: case "": down = N.MOUSEEVENTF_LEFTDOWN; up = N.MOUSEEVENTF_LEFTUP; break;
                default: throw new OpException("invalid", "unknown mouse button '" + button + "'");
            }
        }

        public static void Click(int x, int y, string button, int count, List<ushort> mods)
        {
            uint down, up;
            ButtonFlags(button, out down, out up);
            count = Math.Max(1, Math.Min(3, count));
            try
            {
                if (mods != null && mods.Count > 0) Press(mods);
                MoveTo(x, y);
                // Let hover state settle (menus, web hover handlers) before pressing.
                Thread.Sleep(12);
                var arr = new INPUT[count * 2];
                for (int i = 0; i < count; i++)
                {
                    arr[i * 2] = Mouse(down, 0, 0, 0);
                    arr[i * 2 + 1] = Mouse(up, 0, 0, 0);
                }
                Send(arr, arr.Length);
            }
            finally
            {
                if (mods != null && mods.Count > 0) Release(mods);
            }
        }

        public static void Drag(int x1, int y1, int x2, int y2, int ms, string button)
        {
            uint down, up;
            ButtonFlags(button, out down, out up);
            MoveTo(x1, y1);
            Thread.Sleep(15);
            Send(new[] { Mouse(down, 0, 0, 0) }, 1);
            try
            {
                int steps = Math.Max(4, Math.Min(60, ms / 12));
                for (int i = 1; i <= steps; i++)
                {
                    int x = x1 + (x2 - x1) * i / steps, y = y1 + (y2 - y1) * i / steps;
                    int ax, ay;
                    Abs(x, y, out ax, out ay);
                    Send(new[] { Mouse(N.MOUSEEVENTF_MOVE | N.MOUSEEVENTF_ABSOLUTE | N.MOUSEEVENTF_VIRTUALDESK, ax, ay, 0) }, 1);
                    Thread.Sleep(Math.Max(1, ms / steps));
                }
                MoveTo(x2, y2);
                Thread.Sleep(15);
            }
            finally
            {
                Send(new[] { Mouse(up, 0, 0, 0) }, 1);
            }
        }

        public static void Scroll(int dy, int dx)
        {
            var list = new List<INPUT>();
            // dy > 0 scrolls down (negative wheel delta); dx > 0 scrolls right (positive hwheel delta).
            for (int i = 0; i < Math.Abs(dy) && i < 100; i++) list.Add(Mouse(N.MOUSEEVENTF_WHEEL, 0, 0, (uint)(dy > 0 ? -120 : 120)));
            for (int i = 0; i < Math.Abs(dx) && i < 100; i++) list.Add(Mouse(N.MOUSEEVENTF_HWHEEL, 0, 0, (uint)(dx > 0 ? 120 : -120)));
            // One notch per SendInput call with a tiny gap: many apps coalesce or drop batched wheel events.
            foreach (var e in list)
            {
                Send(new[] { e }, 1);
                Thread.Sleep(4);
            }
        }

        // ------------------------------------------------------------- keyboard

        public static void Press(List<ushort> vks)
        {
            var arr = new INPUT[vks.Count];
            for (int i = 0; i < vks.Count; i++) arr[i] = Key(vks[i], false);
            lock (held) { foreach (var v in vks) held.Add(v); }
            Send(arr, arr.Length);
        }

        public static void Release(List<ushort> vks)
        {
            var arr = new INPUT[vks.Count];
            for (int i = 0; i < vks.Count; i++) arr[i] = Key(vks[vks.Count - 1 - i], true);
            try { Send(arr, arr.Length); }
            catch (Exception e) { Log.W("release failed: " + e.Message); }
            lock (held) { foreach (var v in vks) held.Remove(v); }
        }

        /// Releases every key we hold, plus any modifier that is still logically down.
        public static void ReleaseAll()
        {
            var keys = new List<ushort>();
            lock (held) { keys.AddRange(held); held.Clear(); }
            // Only keys we pressed are released: a modifier the user is physically holding is theirs.
            if (keys.Count == 0) return;
            var arr = new INPUT[keys.Count];
            for (int i = 0; i < keys.Count; i++) arr[i] = Key(keys[i], true);
            try { N.SendInput((uint)arr.Length, arr, cbInput); } catch { }
        }

        /// A key tap on an unassigned virtual key (0xE8): harmless, but it makes this process the
        /// owner of the last input event so SetForegroundWindow is allowed.
        public static void TapUnassignedKey()
        {
            var arr = new INPUT[2];
            arr[0] = Key(0xE8, false); arr[0].ki.wScan = 0;
            arr[1] = Key(0xE8, true); arr[1].ki.wScan = 0;
            try { N.SendInput(2, arr, cbInput); } catch { }
        }

        static readonly Dictionary<string, ushort> named = BuildNames();

        static Dictionary<string, ushort> BuildNames()
        {
            var d = new Dictionary<string, ushort>(StringComparer.Ordinal);
            Action<ushort, string[]> add = delegate (ushort vk, string[] names) { foreach (var n in names) d[n] = vk; };
            add(0x11, new[] { "ctrl", "control", "ctl", "ctrlleft", "lctrl", "leftctrl" });
            add(0xA3, new[] { "rctrl", "rightctrl", "ctrlright" });
            add(0x12, new[] { "alt", "menu", "option", "lalt", "leftalt", "altleft" });
            add(0xA5, new[] { "ralt", "rightalt", "altgr", "altright" });
            add(0x10, new[] { "shift", "lshift", "leftshift", "shiftleft" });
            add(0xA1, new[] { "rshift", "rightshift", "shiftright" });
            add(0x5B, new[] { "win", "windows", "meta", "cmd", "command", "super", "lwin", "winleft", "start" });
            add(0x5C, new[] { "rwin", "winright" });
            add(0x0D, new[] { "enter", "return", "ret", "newline" });
            add(0x09, new[] { "tab" });
            add(0x1B, new[] { "esc", "escape" });
            add(0x20, new[] { "space", "spacebar", "spc" });
            add(0x08, new[] { "backspace", "bksp", "back", "bs" });
            add(0x2E, new[] { "delete", "del" });
            add(0x2D, new[] { "insert", "ins" });
            add(0x24, new[] { "home" });
            add(0x23, new[] { "end" });
            add(0x21, new[] { "pageup", "pgup", "prior" });
            add(0x22, new[] { "pagedown", "pgdn", "pgdown", "next" });
            add(0x25, new[] { "left", "arrowleft", "leftarrow", "larrow" });
            add(0x27, new[] { "right", "arrowright", "rightarrow", "rarrow" });
            add(0x26, new[] { "up", "arrowup", "uparrow" });
            add(0x28, new[] { "down", "arrowdown", "downarrow" });
            add(0x2C, new[] { "printscreen", "prtsc", "prtscn", "printscrn", "print", "snapshot" });
            add(0x14, new[] { "capslock", "caps" });
            add(0x90, new[] { "numlock" });
            add(0x91, new[] { "scrolllock" });
            add(0x13, new[] { "pause", "break" });
            add(0x5D, new[] { "apps", "contextmenu", "application" });
            add(0xAF, new[] { "volumeup", "volup" });
            add(0xAE, new[] { "volumedown", "voldown" });
            add(0xAD, new[] { "volumemute", "mute" });
            add(0xB3, new[] { "playpause", "mediaplaypause", "play" });
            add(0xB0, new[] { "nexttrack", "medianext", "medianexttrack" });
            add(0xB1, new[] { "prevtrack", "mediaprev", "mediaprevious", "previoustrack", "mediaprevtrack" });
            add(0xB2, new[] { "mediastop", "stop" });
            add(0xA6, new[] { "browserback" });
            add(0xA7, new[] { "browserforward" });
            add(0xA8, new[] { "browserrefresh" });
            // Punctuation by name (US positions; actual chars go through VkKeyScan).
            add(0xBB, new[] { "plus", "equals", "equal" });
            add(0xBD, new[] { "minus", "dash", "hyphen" });
            add(0xBC, new[] { "comma" });
            add(0xBE, new[] { "period", "dot", "fullstop" });
            add(0xBF, new[] { "slash", "forwardslash" });
            add(0xDC, new[] { "backslash" });
            add(0xBA, new[] { "semicolon" });
            add(0xDE, new[] { "quote", "apostrophe", "singlequote" });
            add(0xC0, new[] { "backquote", "backtick", "grave", "tilde" });
            add(0xDB, new[] { "bracketleft", "lbracket", "openbracket" });
            add(0xDD, new[] { "bracketright", "rbracket", "closebracket" });
            add(0x6B, new[] { "numadd", "numpadplus", "add" });
            add(0x6D, new[] { "numsubtract", "numpadminus", "subtract" });
            add(0x6A, new[] { "nummultiply", "multiply" });
            add(0x6F, new[] { "numdivide", "divide" });
            add(0x6E, new[] { "numdecimal", "decimal" });
            for (int i = 0; i <= 9; i++) d["num" + i] = (ushort)(0x60 + i);
            for (int i = 0; i <= 9; i++) d["numpad" + i] = (ushort)(0x60 + i);
            for (int i = 1; i <= 24; i++) d["f" + i] = (ushort)(0x6F + i);
            return d;
        }

        static bool IsModifier(ushort vk)
        {
            return vk == 0x11 || vk == 0x12 || vk == 0x10 || vk == 0x5B || vk == 0x5C || vk == 0xA0 || vk == 0xA1 || vk == 0xA2 || vk == 0xA3 || vk == 0xA4 || vk == 0xA5;
        }

        /// Resolves one key token to virtual keys (a shifted punctuation char adds Shift).
        static void ResolveToken(string raw, List<ushort> mods, List<ushort> keys)
        {
            string t = raw.Trim().ToLowerInvariant().Replace("_", "").Replace(" ", "");
            if (t.Length == 0) return;
            ushort vk;
            if (named.TryGetValue(t, out vk))
            {
                if (IsModifier(vk)) { if (!mods.Contains(vk)) mods.Add(vk); }
                else keys.Add(vk);
                return;
            }
            if (t.Length == 1)
            {
                char c = t[0];
                if (c >= 'a' && c <= 'z') { keys.Add((ushort)(c - 'a' + 0x41)); return; }
                if (c >= '0' && c <= '9') { keys.Add((ushort)c); return; }
                short scan = N.VkKeyScan(raw.Trim()[0]);
                if (scan != -1)
                {
                    int shiftState = (scan >> 8) & 0xFF;
                    if ((shiftState & 1) != 0 && !mods.Contains(0x10)) mods.Add(0x10);
                    if ((shiftState & 2) != 0 && !mods.Contains(0x11)) mods.Add(0x11);
                    if ((shiftState & 4) != 0 && !mods.Contains(0x12)) mods.Add(0x12);
                    keys.Add((ushort)(scan & 0xFF));
                    return;
                }
            }
            throw new OpException("invalid", "unknown key '" + raw + "'");
        }

        public static void ParseChord(string chord, out List<ushort> mods, out List<ushort> keys)
        {
            mods = new List<ushort>();
            keys = new List<ushort>();
            if (string.IsNullOrEmpty(chord) || chord.Trim().Length == 0) throw new OpException("invalid", "empty key chord");
            string c = chord.Trim();
            var tokens = new List<string>();
            if (c == "+") tokens.Add("+");
            else if (c.Contains("+"))
            {
                // "ctrl++" => ctrl + '+'
                bool plusKey = c.EndsWith("++");
                string head = plusKey ? c.Substring(0, c.Length - 2) : c;
                foreach (string part in head.Split('+'))
                    if (part.Trim().Length > 0) tokens.Add(part);
                if (plusKey) tokens.Add("+");
            }
            else
            {
                // "ctrl shift s" or a single key
                string[] parts = c.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
                var maybeMods = new List<string>(parts);
                bool allButLastAreMods = parts.Length > 1;
                for (int i = 0; i < parts.Length - 1; i++)
                {
                    ushort v;
                    if (!named.TryGetValue(parts[i].ToLowerInvariant(), out v) || !IsModifier(v)) allButLastAreMods = false;
                }
                if (allButLastAreMods) tokens.AddRange(maybeMods);
                else tokens.Add(c);
            }
            foreach (var tok in tokens) ResolveToken(tok, mods, keys);
            if (keys.Count == 0 && mods.Count == 0) throw new OpException("invalid", "empty key chord");
        }

        /// Presses a chord `repeat` times. Modifiers are always released.
        public static void KeyChord(string chord, int repeat)
        {
            List<ushort> mods, keys;
            ParseChord(chord, out mods, out keys);
            repeat = Math.Max(1, Math.Min(100, repeat));
            if (keys.Count == 0)
            {
                // Modifier-only chord, e.g. "win" (opens Start) or "alt".
                keys = mods; mods = new List<ushort>();
            }
            try
            {
                if (mods.Count > 0) Press(mods);
                for (int r = 0; r < repeat; r++)
                {
                    var arr = new INPUT[keys.Count * 2];
                    for (int i = 0; i < keys.Count; i++) arr[i] = Key(keys[i], false);
                    for (int i = 0; i < keys.Count; i++) arr[keys.Count + i] = Key(keys[keys.Count - 1 - i], true);
                    Send(arr, arr.Length);
                    if (repeat > 1) Thread.Sleep(8);
                }
            }
            finally
            {
                if (mods.Count > 0) Release(mods);
            }
        }

        /// Types text as Unicode key events. \n => Enter, \t => Tab. Batched in chunks so slow apps keep up.
        public static void Type(string text, int perCharMs, Func<bool> cancelled)
        {
            if (string.IsNullOrEmpty(text)) return;
            const int chunkChars = 24;
            var buf = new List<INPUT>(chunkChars * 2 + 4);
            int charsInChunk = 0;
            for (int i = 0; i < text.Length; i++)
            {
                char c = text[i];
                if (c == '\r')
                {
                    if (i + 1 < text.Length && text[i + 1] == '\n') continue;
                    c = '\n';
                }
                if (c == '\n') { buf.Add(Key(0x0D, false)); buf.Add(Key(0x0D, true)); }
                else if (c == '\t') { buf.Add(Key(0x09, false)); buf.Add(Key(0x09, true)); }
                else if (char.IsHighSurrogate(c) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1]))
                {
                    // Surrogate pair: both downs, then both ups, so the app receives a complete pair.
                    char lo = text[i + 1];
                    buf.Add(Unicode(c, false)); buf.Add(Unicode(lo, false));
                    buf.Add(Unicode(c, true)); buf.Add(Unicode(lo, true));
                    i++;
                }
                else { buf.Add(Unicode(c, false)); buf.Add(Unicode(c, true)); }
                charsInChunk++;
                if (perCharMs > 0)
                {
                    Send(buf.ToArray(), buf.Count); buf.Clear(); charsInChunk = 0;
                    Thread.Sleep(perCharMs);
                    if (cancelled != null && cancelled()) throw new OpException("blocked", "typing cancelled");
                }
                else if (charsInChunk >= chunkChars)
                {
                    Send(buf.ToArray(), buf.Count); buf.Clear(); charsInChunk = 0;
                    Thread.Sleep(3);
                    if (cancelled != null && cancelled()) throw new OpException("blocked", "typing cancelled");
                }
            }
            if (buf.Count > 0) Send(buf.ToArray(), buf.Count);
        }

        // ------------------------------------------------------------ clipboard

        static IDataObject savedClip;
        static bool haveSaved;
        static int pasteSeq;

        /// Sets the clipboard, sends Ctrl+V, then restores the previous clipboard shortly after
        /// (asynchronously, so the step returns at once; a following paste cancels the restore).
        public static void Paste(string text)
        {
            int seq = Interlocked.Increment(ref pasteSeq);
            bool ok = Workers.Clip.Run(delegate
            {
                if (!haveSaved)
                {
                    savedClip = null;
                    try
                    {
                        IDataObject cur = Clipboard.GetDataObject();
                        if (cur != null)
                        {
                            var copy = new DataObject();
                            foreach (string f in cur.GetFormats(false))
                            {
                                try { object v = cur.GetData(f, false); if (v != null) copy.SetData(f, false, v); } catch { }
                            }
                            savedClip = copy;
                        }
                    }
                    catch (Exception e) { Log.W("clipboard save failed: " + e.Message); }
                    haveSaved = true;
                }
                Clipboard.SetDataObject(new DataObject(DataFormats.UnicodeText, text), true, 10, 20);
            }, 3000);
            if (!ok) throw new OpException("timeout", "clipboard is busy");
            KeyChord("ctrl+v", 1);
            var t = new Thread(delegate ()
            {
                Thread.Sleep(400);
                if (Volatile.Read(ref pasteSeq) != seq) return;
                Workers.Clip.Run(delegate
                {
                    if (Volatile.Read(ref pasteSeq) != seq || !haveSaved) return;
                    try
                    {
                        if (savedClip != null) Clipboard.SetDataObject(savedClip, true, 10, 20);
                        else Clipboard.Clear();
                    }
                    catch (Exception e) { Log.W("clipboard restore failed: " + e.Message); }
                    savedClip = null;
                    haveSaved = false;
                }, 3000);
            });
            t.IsBackground = true;
            t.Start();
        }
    }
}
