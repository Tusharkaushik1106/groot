// Executes InputSteps and produces StepResults.
using System;
using System.Collections.Generic;
using System.Threading;
using System.Windows.Automation;

namespace Groot
{
    static class Steps
    {
        static readonly object inputLock = new object();
        public static volatile int CancelSeq;

        public static List<object> RunAll(List<object> steps)
        {
            var results = new List<object>();
            if (steps == null) throw new OpException("invalid", "act needs a steps array");
            if (!Monitor.TryEnter(inputLock, 8000)) throw new OpException("timeout", "another action is still running");
            try
            {
                int seq = CancelSeq;
                foreach (object o in steps)
                {
                    if (CancelSeq != seq) break;
                    var step = o as IDictionary<string, object>;
                    JObj r = Run(step, delegate { return CancelSeq != seq; });
                    results.Add(r);
                    if (!(bool)r["ok"]) break;
                }
            }
            finally
            {
                Monitor.Exit(inputLock);
            }
            return results;
        }

        static JObj Ok(string detail) { var j = new JObj(); j["ok"] = true; if (detail != null) j["detail"] = detail; return j; }

        static JObj Fail(string code, string error)
        {
            var j = new JObj();
            j["ok"] = false; j["code"] = code; j["error"] = error;
            return j;
        }

        static JObj At(JObj j, int x, int y)
        {
            var p = new JObj(); p["x"] = x; p["y"] = y;
            j["at"] = p;
            return j;
        }

        public static JObj Run(IDictionary<string, object> step, Func<bool> cancelled)
        {
            double t0 = Clock.Ms;
            JObj r;
            try
            {
                if (step == null) throw new OpException("invalid", "step must be an object");
                r = Exec(step, cancelled);
            }
            catch (OpException e) { r = Fail(e.Code, e.Message); }
            catch (Exception e)
            {
                Log.W("step failed: " + e);
                r = Fail("failed", e.GetType().Name + ": " + e.Message);
            }
            finally
            {
                Input.ReleaseAll();
            }
            r["ms"] = Math.Round(Clock.Ms - t0, 1);
            return r;
        }

        static List<ushort> Mods(IDictionary<string, object> step)
        {
            var arr = Json.Arr(step, "mods");
            if (arr == null || arr.Count == 0) return null;
            var all = new List<ushort>();
            foreach (object m in arr)
            {
                List<ushort> mods, keys;
                Input.ParseChord(Convert.ToString(m), out mods, out keys);
                all.AddRange(mods);
                all.AddRange(keys);
            }
            return all;
        }

        static void CheckPointTarget(int x, int y)
        {
            R vs = Win.VirtualScreen();
            if (!vs.Contains(x, y)) throw new OpException("invalid", "point " + x + "," + y + " is outside the screen");
            IntPtr h = N.WindowFromPoint(new POINT { X = x, Y = y });
            if (h != IntPtr.Zero)
            {
                IntPtr root = N.GetAncestor(h, N.GA_ROOT);
                if (root != IntPtr.Zero && Win.WindowElevated(root))
                    throw new OpException("elevated", "the window at " + x + "," + y + " ('" + N.WindowText(root) + "') runs as administrator; Groot cannot click into it");
            }
        }

        /// Keyboard input goes to the foreground window: make sure it is not Groot's own UI and not elevated.
        static string PrepareKeyboardTarget()
        {
            string note = null;
            if (Win.ForegroundIsSelf())
            {
                IntPtr target = Win.EffectiveForeground();
                if (target != IntPtr.Zero && !Win.IsSelf(N.Pid(target)))
                {
                    string how;
                    if (Win.Focus(target, out how)) note = "focused '" + N.WindowText(target) + "' first";
                }
            }
            IntPtr fg = N.GetForegroundWindow();
            if (fg != IntPtr.Zero && Win.WindowElevated(N.GetAncestor(fg, N.GA_ROOT)))
                throw new OpException("elevated", "the foreground window ('" + N.WindowText(fg) + "') runs as administrator; Groot cannot type into it");
            return note;
        }

        static JObj Exec(IDictionary<string, object> step, Func<bool> cancelled)
        {
            string t = Json.Str(step, "t", "");
            switch (t)
            {
                case "click":
                    {
                        int x = Json.Int(step, "x", int.MinValue), y = Json.Int(step, "y", int.MinValue);
                        if (x == int.MinValue || y == int.MinValue) throw new OpException("invalid", "click needs x and y");
                        CheckPointTarget(x, y);
                        string button = Json.Str(step, "button", "left");
                        int count = Json.Int(step, "count", 1);
                        Input.Click(x, y, button, count, Mods(step));
                        return At(Ok((count > 1 ? (count == 2 ? "double-" : "triple-") : "") + (button == "left" ? "" : button + "-") + "clicked " + x + "," + y), x, y);
                    }
                case "move":
                    {
                        int x = Json.Int(step, "x", 0), y = Json.Int(step, "y", 0);
                        Input.MoveTo(x, y);
                        return At(Ok("moved to " + x + "," + y), x, y);
                    }
                case "drag":
                    {
                        var from = Json.Obj(step, "from"); var to = Json.Obj(step, "to");
                        if (from == null || to == null) throw new OpException("invalid", "drag needs from and to");
                        int x1 = Json.Int(from, "x", 0), y1 = Json.Int(from, "y", 0), x2 = Json.Int(to, "x", 0), y2 = Json.Int(to, "y", 0);
                        CheckPointTarget(x1, y1);
                        Input.Drag(x1, y1, x2, y2, Math.Max(50, Math.Min(5000, Json.Int(step, "ms", 300))), Json.Str(step, "button", "left"));
                        return At(Ok("dragged " + x1 + "," + y1 + " to " + x2 + "," + y2), x2, y2);
                    }
                case "scroll":
                    {
                        int dy = Json.Int(step, "dy", 0), dx = Json.Int(step, "dx", 0);
                        POINT cur; N.GetCursorPos(out cur);
                        int x = Json.Int(step, "x", cur.X), y = Json.Int(step, "y", cur.Y);
                        if (Json.Has(step, "x") || Json.Has(step, "y"))
                        {
                            CheckPointTarget(x, y);
                            Input.MoveTo(x, y);
                        }
                        Input.Scroll(dy, dx);
                        return At(Ok("scrolled " + (dy != 0 ? (dy > 0 ? "down " : "up ") + Math.Abs(dy) : "") + (dx != 0 ? (dy != 0 ? ", " : "") + (dx > 0 ? "right " : "left ") + Math.Abs(dx) : "")), x, y);
                    }
                case "type":
                    {
                        string text = Json.Str(step, "text", "");
                        string note = PrepareKeyboardTarget();
                        Input.Type(text, Math.Max(0, Json.Int(step, "perCharMs", 0)), cancelled);
                        return Ok("typed " + text.Length + " chars" + (note != null ? " (" + note + ")" : ""));
                    }
                case "paste":
                    {
                        string text = Json.Str(step, "text", "");
                        string note = PrepareKeyboardTarget();
                        Input.Paste(text);
                        return Ok("pasted " + text.Length + " chars" + (note != null ? " (" + note + ")" : ""));
                    }
                case "key":
                    {
                        string chord = Json.Str(step, "chord", "");
                        int repeat = Json.Int(step, "repeat", 1);
                        List<ushort> m, k;
                        Input.ParseChord(chord, out m, out k); // validate before touching focus
                        string note = PrepareKeyboardTarget();
                        Input.KeyChord(chord, repeat);
                        return Ok("pressed " + chord + (repeat > 1 ? " x" + repeat : "") + (note != null ? " (" + note + ")" : ""));
                    }
                case "clickEl": return ClickEl(step);
                case "setValue": return SetValue(step);
                case "focusEl": return FocusEl(step);
                case "focusWindow":
                    {
                        IntPtr h = IntPtr.Zero;
                        long hw = Json.Long(step, "hwnd", 0);
                        if (hw != 0) h = new IntPtr(hw);
                        else h = Win.Find(Json.Str(step, "match", ""));
                        if (h == IntPtr.Zero || !N.IsWindow(h)) throw new OpException("not_found", "no window matches '" + Json.Str(step, "match", hw.ToString()) + "'");
                        var w = Win.Describe(h, IntPtr.Zero);
                        if (w.Elevated) throw new OpException("elevated", "'" + w.Title + "' runs as administrator; Groot can see it but cannot drive it");
                        string how;
                        if (!Win.Focus(h, out how)) throw new OpException("blocked", "could not bring '" + w.Title + "' to the front: " + how);
                        var r = Ok("focused '" + w.Title + "' (" + w.Process + ")");
                        R fr = R.FromRECT(N.FrameBounds(h));
                        r["rect"] = fr.ToJson();
                        return At(r, fr.CX, fr.CY);
                    }
                case "launch":
                    return Ok(Apps.Launch(Json.Str(step, "target", ""), Json.Str(step, "args", null)));
                case "windowOp":
                    {
                        long hw = Json.Long(step, "hwnd", 0);
                        IntPtr h = hw != 0 ? new IntPtr(hw) : Win.EffectiveForeground();
                        if (h == IntPtr.Zero || !N.IsWindow(h)) throw new OpException("not_found", "window not found");
                        if (Win.IsSelf(N.Pid(h))) throw new OpException("invalid", "refusing to operate on Groot's own window");
                        if (Win.WindowElevated(h)) throw new OpException("elevated", "'" + N.WindowText(h) + "' runs as administrator; Groot cannot change it");
                        string title = N.WindowText(h);
                        string d = Win.Op(Json.Str(step, "op", ""), h);
                        var r = Ok(d + " '" + title + "'");
                        R fr = R.FromRECT(N.FrameBounds(h));
                        r["rect"] = fr.ToJson();
                        return r;
                    }
                case "wait":
                    {
                        int ms = Math.Max(0, Math.Min(60000, Json.Int(step, "ms", 0)));
                        double end = Clock.Ms + ms;
                        while (Clock.Ms < end)
                        {
                            if (cancelled()) throw new OpException("blocked", "wait cancelled");
                            Thread.Sleep((int)Math.Max(1, Math.Min(25, end - Clock.Ms)));
                        }
                        return Ok("waited " + ms + " ms");
                    }
            }
            throw new OpException("invalid", "unknown step type '" + t + "'");
        }

        static ElRec Live(IDictionary<string, object> step)
        {
            if (!Json.Has(step, "id") || !Json.Has(step, "gen")) throw new OpException("invalid", "element step needs id and gen");
            var rec = Uia.Resolve(Json.Long(step, "gen", 0), Json.Int(step, "id", 0));
            if (Win.WindowElevated(new IntPtr(rec.Hwnd))) throw new OpException("elevated", "the element's window runs as administrator; Groot cannot drive it");
            var fresh = Uia.Refresh(rec, 2000);
            fresh.Id = rec.Id;
            return fresh;
        }

        static string Label(ElRec e)
        {
            return e.Role + (e.Name.Length > 0 ? " '" + Text.Truncate(e.Name, 60) + "'" : "");
        }

        /// Makes sure the element has an on-screen rect to click; scrolls it into view if needed.
        static ElRec EnsureVisible(ElRec e)
        {
            R vs = Win.VirtualScreen();
            if (!e.Rect.Empty && e.Rect.Intersects(vs)) return e;
            if (e.HasScrollItem)
            {
                var el = e.El;
                Uia.RunPattern(delegate { ((ScrollItemPattern)Uia.Pattern(el, ScrollItemPattern.Pattern)).ScrollIntoView(); }, 1500);
                var f = Uia.Refresh(e, 1500);
                f.Id = e.Id;
                if (!f.Rect.Empty) return f;
            }
            throw new OpException("not_found", Label(e) + " is not visible on screen");
        }

        static JObj MouseClickEl(ElRec e, string button, int count, string why)
        {
            e = EnsureVisible(e);
            R vs = Win.VirtualScreen();
            R r = e.Rect.Intersect(vs);
            int x = r.CX, y = r.CY;
            CheckPointTarget(x, y);
            Input.Click(x, y, button, count, null);
            var j = Ok((count > 1 ? "double-clicked " : "clicked ") + Label(e) + (why != null ? " (" + why + ")" : ""));
            j["rect"] = e.Rect.ToJson();
            return At(j, x, y);
        }

        static JObj ClickEl(IDictionary<string, object> step)
        {
            string how = Json.Str(step, "how", "auto");
            string button = Json.Str(step, "button", "left");
            int count = Json.Int(step, "count", 1);
            var e = Live(step);
            bool simple = button == "left" && count == 1;
            if (how == "mouse" || (how == "auto" && !simple)) return MouseClickEl(e, button, count, null);
            if (how == "pattern" && !simple) throw new OpException("invalid", "pattern clicks support a single left click only");

            // Pick the pattern. Mouse is preferred for text fields (caret placement / focus) and for
            // web content other than links and checkboxes (pages often listen for real pointer events).
            string pattern = null;
            string role = e.Role;
            if (role == "edit" || role == "document" || role == "slider" || role == "text") pattern = null;
            else if (e.Web)
            {
                if (role == "link" && e.HasInvoke) pattern = "invoke";
                else if ((role == "checkbox" || role == "radiobutton") && e.HasToggle) pattern = "toggle";
            }
            else if (role == "checkbox" && e.HasToggle) pattern = "toggle";
            else if ((role == "radiobutton" || role == "tabitem" || role == "listitem" || role == "treeitem" || role == "dataitem") && e.HasSel) pattern = "select";
            else if (role == "combobox" && e.HasExpand) pattern = "expand";
            else if (role == "menuitem" && e.HasExpand && e.Expand != ExpandCollapseState.LeafNode) pattern = "expand";
            else if (e.HasInvoke) pattern = "invoke";
            else if (e.HasToggle) pattern = "toggle";
            else if (e.HasSel) pattern = "select";
            else if (e.HasExpand && e.Expand != ExpandCollapseState.LeafNode) pattern = "expand";

            if (pattern == null)
            {
                if (how == "pattern") throw new OpException("failed", Label(e) + " supports no clickable pattern");
                return MouseClickEl(e, button, count, null);
            }
            var el = e.El;
            string state;
            string verb;
            try
            {
                switch (pattern)
                {
                    case "invoke":
                        verb = "invoked";
                        state = Uia.RunPattern(delegate { ((InvokePattern)Uia.Pattern(el, InvokePattern.Pattern)).Invoke(); }, 800);
                        break;
                    case "toggle":
                        verb = "toggled";
                        state = Uia.RunPattern(delegate { ((TogglePattern)Uia.Pattern(el, TogglePattern.Pattern)).Toggle(); }, 800);
                        break;
                    case "select":
                        verb = "selected";
                        state = Uia.RunPattern(delegate { ((SelectionItemPattern)Uia.Pattern(el, SelectionItemPattern.Pattern)).Select(); }, 800);
                        break;
                    default:
                        {
                            bool expanded = e.Expand == ExpandCollapseState.Expanded;
                            verb = expanded ? "collapsed" : "expanded";
                            state = Uia.RunPattern(delegate
                            {
                                var p = (ExpandCollapsePattern)Uia.Pattern(el, ExpandCollapsePattern.Pattern);
                                if (expanded) p.Collapse(); else p.Expand();
                            }, 800);
                            break;
                        }
                }
            }
            catch (OpException ex)
            {
                if (ex.Code == "stale_element" || how == "pattern") throw;
                return MouseClickEl(e, button, count, pattern + " failed, used mouse");
            }
            var j = Ok(verb + " " + Label(e) + (state == "pending" ? " (call still blocked: a modal dialog probably opened)" : ""));
            j["rect"] = e.Rect.ToJson();
            if (!e.Rect.Empty) At(j, e.Rect.CX, e.Rect.CY);
            return j;
        }

        static JObj SetValue(IDictionary<string, object> step)
        {
            string text = Json.Str(step, "text", "");
            var e = Live(step);
            var el = e.El;
            if (e.HasValue && !e.ValueReadOnly)
            {
                try
                {
                    string st = Uia.RunPattern(delegate { ((ValuePattern)Uia.Pattern(el, ValuePattern.Pattern)).SetValue(text); }, 1500);
                    var j = Ok("set value of " + Label(e) + (st == "pending" ? " (call still pending)" : ""));
                    j["rect"] = e.Rect.ToJson();
                    if (!e.Rect.Empty) At(j, e.Rect.CX, e.Rect.CY);
                    return j;
                }
                catch (OpException ex)
                {
                    if (ex.Code == "stale_element") throw;
                    Log.W("ValuePattern.SetValue failed, falling back to typing: " + ex.Message);
                }
            }
            // Fallback: focus, select all, type.
            bool focused = false;
            try
            {
                string st = Uia.RunPattern(delegate { el.SetFocus(); }, 1000);
                focused = st == "done";
            }
            catch (OpException ex) { if (ex.Code == "stale_element") throw; }
            JObj res = null;
            if (!focused || e.Web) res = MouseClickEl(e, "left", 1, null);
            string note = PrepareKeyboardTarget();
            Input.KeyChord("ctrl+a", 1);
            if (text.Length == 0) Input.KeyChord("delete", 1);
            else if (text.Length > 200) Input.Paste(text);
            else Input.Type(text, 0, null);
            var r = Ok("typed into " + Label(e) + (note != null ? " (" + note + ")" : ""));
            r["rect"] = e.Rect.ToJson();
            if (res != null && res.ContainsKey("at")) r["at"] = res["at"];
            else if (!e.Rect.Empty) At(r, e.Rect.CX, e.Rect.CY);
            return r;
        }

        static JObj FocusEl(IDictionary<string, object> step)
        {
            var e = Live(step);
            var el = e.El;
            try
            {
                string st = Uia.RunPattern(delegate { el.SetFocus(); }, 1000);
                var j = Ok("focused " + Label(e) + (st == "pending" ? " (call still pending)" : ""));
                j["rect"] = e.Rect.ToJson();
                if (!e.Rect.Empty) At(j, e.Rect.CX, e.Rect.CY);
                return j;
            }
            catch (OpException ex)
            {
                if (ex.Code == "stale_element") throw;
                return MouseClickEl(e, "left", 1, "SetFocus failed, clicked instead");
            }
        }
    }
}
