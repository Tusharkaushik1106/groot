// UI Automation: cached breadth-first tree walk, element store, pattern-based actions.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Automation;

namespace Groot
{
    sealed class ElRec
    {
        public AutomationElement El;
        public int Id;
        public string Role;
        public string Name;
        public string Value;
        public R Rect;
        public long Hwnd;
        public string Flags;
        public bool Interactive;
        public bool Web;
        public bool NameFromAid;
        public int Seq; // discovery order
        public int RootIndex;
        public bool HasInvoke, HasToggle, HasSel, HasExpand, HasValue, ValueReadOnly, HasScrollItem, HasText, IsPassword;
        public ExpandCollapseState Expand = ExpandCollapseState.LeafNode;

        public JObj ToJson()
        {
            var j = new JObj();
            j["id"] = Id;
            j["role"] = Role;
            j["name"] = Name;
            if (Value != null && !IsPassword) j["value"] = Value;
            j["rect"] = Rect.ToJson();
            j["flags"] = Flags;
            j["hwnd"] = Hwnd;
            return j;
        }
    }

    sealed class WalkRoot
    {
        public IntPtr Hwnd;
        public R Clip;
        public List<R> Occluders;
        public bool Chromium;
    }

    sealed class WalkResult
    {
        public List<ElRec> Elements = new List<ElRec>();
        public bool Complete = true;
        public int Calls;
        public int Visited;
    }

    static class Uia
    {
        [ThreadStatic] static CacheRequest crChildren;
        [ThreadStatic] static CacheRequest crElement;

        static readonly AutomationProperty[] Props = new AutomationProperty[]
        {
            AutomationElement.NameProperty,
            AutomationElement.ControlTypeProperty,
            AutomationElement.BoundingRectangleProperty,
            AutomationElement.IsEnabledProperty,
            AutomationElement.IsOffscreenProperty,
            AutomationElement.IsKeyboardFocusableProperty,
            AutomationElement.HasKeyboardFocusProperty,
            AutomationElement.IsPasswordProperty,
            AutomationElement.AutomationIdProperty,
            AutomationElement.IsInvokePatternAvailableProperty,
            AutomationElement.IsValuePatternAvailableProperty,
            AutomationElement.IsTogglePatternAvailableProperty,
            AutomationElement.IsExpandCollapsePatternAvailableProperty,
            AutomationElement.IsSelectionItemPatternAvailableProperty,
            AutomationElement.IsScrollPatternAvailableProperty,
            AutomationElement.IsScrollItemPatternAvailableProperty,
            AutomationElement.IsTextPatternAvailableProperty,
            AutomationElement.IsRangeValuePatternAvailableProperty,
            ValuePattern.ValueProperty,
            ValuePattern.IsReadOnlyProperty,
            TogglePattern.ToggleStateProperty,
            SelectionItemPattern.IsSelectedProperty,
            ExpandCollapsePattern.ExpandCollapseStateProperty,
            RangeValuePattern.ValueProperty,
        };

        static CacheRequest MakeRequest(TreeScope scope)
        {
            var cr = new CacheRequest();
            cr.AutomationElementMode = AutomationElementMode.Full; // we act on these elements later
            cr.TreeFilter = Automation.ControlViewCondition;
            cr.TreeScope = scope;
            foreach (var p in Props) cr.Add(p);
            return cr;
        }

        static CacheRequest Children { get { if (crChildren == null) crChildren = MakeRequest(TreeScope.Element | TreeScope.Children); return crChildren; } }
        static CacheRequest ElementOnly { get { if (crElement == null) crElement = MakeRequest(TreeScope.Element); return crElement; } }

        static readonly Dictionary<int, string> roleCache = new Dictionary<int, string>();
        static string RoleOf(ControlType ct)
        {
            if (ct == null) return "custom";
            lock (roleCache)
            {
                string r;
                if (roleCache.TryGetValue(ct.Id, out r)) return r;
                string p = ct.ProgrammaticName ?? "";
                int dot = p.LastIndexOf('.');
                r = (dot >= 0 ? p.Substring(dot + 1) : p).ToLowerInvariant();
                if (r == "hyperlink") r = "link";
                roleCache[ct.Id] = r;
                return r;
            }
        }

        static readonly HashSet<string> InteractiveRoles = new HashSet<string>(new[] {
            "button", "link", "edit", "menuitem", "tabitem", "checkbox", "radiobutton", "combobox", "listitem",
            "treeitem", "slider", "splitbutton", "document", "spinner", "dataitem", "headeritem" });
        // Roles whose children carry no extra information for the agent (do not descend).
        static readonly HashSet<string> AtomicRoles = new HashSet<string>(new[] {
            "button", "link", "checkbox", "radiobutton", "edit", "slider", "image", "text", "scrollbar", "thumb",
            "progressbar", "separator", "headeritem", "tooltip", "spinner" });
        // Roles whose children are hidden while collapsed.
        static readonly HashSet<string> CollapsibleRoles = new HashSet<string>(new[] {
            "menuitem", "treeitem", "combobox", "splitbutton", "button" });

        static object CachedValue(AutomationElement e, AutomationProperty p)
        {
            try
            {
                object v = e.GetCachedPropertyValue(p, true);
                if (v == AutomationElement.NotSupported) return null;
                return v;
            }
            catch { return null; }
        }

        static bool CachedBool(AutomationElement e, AutomationProperty p)
        {
            object v = CachedValue(e, p);
            return v is bool && (bool)v;
        }

        static R ToR(System.Windows.Rect r)
        {
            if (r.IsEmpty || double.IsInfinity(r.Width) || double.IsNaN(r.Width)) return new R(0, 0, 0, 0);
            return new R((int)Math.Round(r.X), (int)Math.Round(r.Y), (int)Math.Round(r.Width), (int)Math.Round(r.Height));
        }

        static bool HasLetter(string s)
        {
            foreach (char c in s) if (char.IsLetter(c)) return true;
            return false;
        }

        /// Builds an ElRec from an element's cached properties.
        static ElRec Read(AutomationElement e, out bool offscreen)
        {
            var rec = new ElRec();
            rec.El = e;
            offscreen = false;
            AutomationElement.AutomationElementInformation c;
            try { c = e.Cached; } catch { return null; }
            try { rec.Role = RoleOf(c.ControlType); } catch { rec.Role = "custom"; }
            try { rec.Name = Text.Collapse(c.Name, 120); } catch { rec.Name = ""; }
            try { rec.Rect = ToR(c.BoundingRectangle); } catch { rec.Rect = new R(0, 0, 0, 0); }
            try { offscreen = c.IsOffscreen; } catch { }
            bool enabled = true, focusable = false, focused = false;
            try { enabled = c.IsEnabled; } catch { }
            try { focusable = c.IsKeyboardFocusable; } catch { }
            try { focused = c.HasKeyboardFocus; } catch { }
            try { rec.IsPassword = c.IsPassword; } catch { }
            if (rec.Name.Length == 0)
            {
                string aid = "";
                try { aid = c.AutomationId ?? ""; } catch { }
                if (aid.Length > 0 && aid.Length <= 60 && HasLetter(aid) && aid.IndexOf('{') < 0) { rec.Name = aid; rec.NameFromAid = true; }
            }
            rec.HasInvoke = CachedBool(e, AutomationElement.IsInvokePatternAvailableProperty);
            rec.HasValue = CachedBool(e, AutomationElement.IsValuePatternAvailableProperty);
            rec.HasToggle = CachedBool(e, AutomationElement.IsTogglePatternAvailableProperty);
            rec.HasExpand = CachedBool(e, AutomationElement.IsExpandCollapsePatternAvailableProperty);
            rec.HasSel = CachedBool(e, AutomationElement.IsSelectionItemPatternAvailableProperty);
            rec.HasScrollItem = CachedBool(e, AutomationElement.IsScrollItemPatternAvailableProperty);
            rec.HasText = CachedBool(e, AutomationElement.IsTextPatternAvailableProperty);
            bool hasScroll = CachedBool(e, AutomationElement.IsScrollPatternAvailableProperty);
            bool hasRange = CachedBool(e, AutomationElement.IsRangeValuePatternAvailableProperty);
            rec.ValueReadOnly = rec.HasValue && CachedBool(e, ValuePattern.IsReadOnlyProperty);

            var sb = new System.Text.StringBuilder(8);
            if (focused) sb.Append('f');
            if (!enabled) sb.Append('d');
            if (rec.HasToggle)
            {
                object ts = CachedValue(e, TogglePattern.ToggleStateProperty);
                if (ts is ToggleState && (ToggleState)ts == ToggleState.On) sb.Append('c');
            }
            if (rec.HasSel && CachedBool(e, SelectionItemPattern.IsSelectedProperty)) sb.Append('s');
            if (rec.HasExpand)
            {
                object es = CachedValue(e, ExpandCollapsePattern.ExpandCollapseStateProperty);
                if (es is ExpandCollapseState) rec.Expand = (ExpandCollapseState)es;
                if (rec.Expand == ExpandCollapseState.Expanded || rec.Expand == ExpandCollapseState.PartiallyExpanded) sb.Append('x');
            }
            if (rec.IsPassword) sb.Append('p');
            if (focusable) sb.Append('k');
            if (rec.HasInvoke) sb.Append('i');
            if (rec.HasValue && !rec.ValueReadOnly) sb.Append('v');
            if (rec.HasToggle) sb.Append('t');
            if (rec.HasExpand && rec.Expand != ExpandCollapseState.LeafNode) sb.Append('e');
            if (rec.HasSel) sb.Append('l');
            if (hasScroll) sb.Append('r');
            rec.Flags = sb.ToString();

            if (!rec.IsPassword)
            {
                if (rec.HasValue)
                {
                    string v = CachedValue(e, ValuePattern.ValueProperty) as string;
                    if (!string.IsNullOrEmpty(v)) rec.Value = Text.CleanValue(v, 200);
                }
                else if (hasRange)
                {
                    object rv = CachedValue(e, RangeValuePattern.ValueProperty);
                    if (rv is double) rec.Value = ((double)rv).ToString(System.Globalization.CultureInfo.InvariantCulture);
                }
            }
            rec.Interactive = InteractiveRoles.Contains(rec.Role) || rec.HasInvoke || rec.HasToggle || rec.HasSel
                || (rec.HasExpand && rec.Expand != ExpandCollapseState.LeafNode && rec.Role != "pane" && rec.Role != "group")
                || (rec.HasValue && !rec.ValueReadOnly);
            if (rec.Role == "window" || rec.Role == "titlebar" || rec.Role == "menubar" || rec.Role == "scrollbar" || rec.Role == "thumb") rec.Interactive = false;
            return rec;
        }

        // ------------------------------------------------------------------ walk

        static readonly HashSet<IntPtr> kicked = new HashSet<IntPtr>();

        /// Chromium only builds its web accessibility tree once an assistive client asks for it.
        /// Asking for the IAccessible of each render widget turns it on. Returns true if a widget was
        /// kicked for the first time (its tree may need a moment to appear).
        static bool KickChromium(IntPtr top)
        {
            var widgets = new List<IntPtr>();
            N.EnumChildWindows(top, delegate (IntPtr h, IntPtr l)
            {
                if (N.ClassName(h) == "Chrome_RenderWidgetHostHWND") widgets.Add(h);
                return true;
            }, IntPtr.Zero);
            bool fresh = false;
            foreach (var w in widgets)
            {
                lock (kicked) { if (kicked.Contains(w)) continue; kicked.Add(w); }
                fresh = true;
                try
                {
                    Guid iid = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71"); // IID_IAccessible
                    object acc;
                    N.AccessibleObjectFromWindow(w, 0xFFFFFFFC /* OBJID_CLIENT */, ref iid, out acc);
                    if (acc != null) Marshal.ReleaseComObject(acc);
                }
                catch (Exception e) { Log.W("chromium kick failed: " + e.Message); }
            }
            return fresh;
        }

        sealed class QNode
        {
            public AutomationElement El;
            public string InteractiveName; // nearest interactive ancestor's name (for text de-dup)
            public bool Web;
            public int Depth;
            public ElRec Item; // native list/data item this node is a direct child of (cells are folded into it)
        }

        /// Folds a details-view cell (Explorer: edit children named after the column) into its item's
        /// value instead of listing it. Returns true when the cell was consumed.
        static bool FoldCell(ElRec item, ElRec cell)
        {
            if (item == null || cell.Role != "edit") return false;
            bool settable = cell.HasValue && !cell.ValueReadOnly;
            string v = cell.Value ?? "";
            if (v.Length == 0 || v == item.Name) return !settable || v == item.Name; // empty or duplicate cell
            if (settable) return false; // a real editable cell: keep it as an element
            string part = (cell.Name.Length > 0 ? cell.Name + ": " : "") + Text.Collapse(v, 80);
            string cur = item.Value;
            if (cur == null || cur == item.Name) cur = "";
            if (cur.Length + part.Length + 2 <= 200) item.Value = cur.Length == 0 ? part : cur + "; " + part;
            return true;
        }

        /// Walks roots breadth-first, one cross-process call per expanded container. Elements are
        /// appended to `res.Elements` as they are found so a caller that gives up early still has them.
        public static void Walk(List<WalkRoot> roots, int maxElements, double deadline, WalkResult res, Func<bool> abandoned)
        {
            int interactive = 0;
            int seq = 0;
            int hardCap = Math.Max(maxElements * 3, maxElements + 50);
            for (int ri = 0; ri < roots.Count; ri++)
            {
                var root = roots[ri];
                if (Clock.Ms > deadline || abandoned()) { res.Complete = false; return; }
                bool freshKick = false;
                if (root.Chromium) freshKick = KickChromium(root.Hwnd);
                if (freshKick)
                {
                    // Give the renderer a moment to publish its tree (only on first contact).
                    double wait = Math.Min(100, (deadline - Clock.Ms) / 4);
                    if (wait > 0) Thread.Sleep((int)wait);
                }
                int startCount, startInteractive;
                lock (res.Elements) startCount = res.Elements.Count;
                startInteractive = interactive;
                for (int attempt = 0; ; attempt++)
                {
                AutomationElement rootEl;
                try
                {
                    using (ElementOnly.Activate()) { rootEl = AutomationElement.FromHandle(root.Hwnd); }
                    res.Calls++;
                }
                catch (Exception e)
                {
                    Log.W("FromHandle(" + root.Hwnd + ") failed: " + e.GetType().Name + ": " + e.Message);
                    break;
                }
                var q = new Queue<QNode>();
                q.Enqueue(new QNode { El = rootEl, InteractiveName = null, Web = false, Depth = 0 });
                while (q.Count > 0)
                {
                    if (Clock.Ms > deadline || abandoned()) { res.Complete = false; return; }
                    if (interactive >= maxElements || res.Elements.Count >= hardCap) { res.Complete = false; return; }
                    var node = q.Dequeue();
                    AutomationElementCollection kids;
                    try
                    {
                        var upd = node.El.GetUpdatedCache(Children);
                        res.Calls++;
                        kids = upd.CachedChildren;
                    }
                    catch (ElementNotAvailableException) { continue; }
                    catch (Exception e)
                    {
                        Log.W("GetUpdatedCache failed: " + e.GetType().Name + ": " + e.Message);
                        continue;
                    }
                    if (kids == null) continue;
                    foreach (AutomationElement k in kids)
                    {
                        res.Visited++;
                        bool offscreen;
                        ElRec rec = Read(k, out offscreen);
                        if (rec == null) continue;
                        bool web = node.Web || (root.Chromium && rec.Role == "document");
                        rec.Web = web;
                        bool visible = !offscreen && !rec.Rect.Empty && rec.Rect.Intersects(root.Clip);
                        if (visible && root.Occluders != null)
                        {
                            foreach (var o in root.Occluders) if (o.Contains(rec.Rect.CX, rec.Rect.CY)) { visible = false; break; }
                        }
                        if (web && rec.NameFromAid) rec.Name = ""; // DOM ids are noise
                        bool keep = false;
                        if (visible && node.Item != null && FoldCell(node.Item, rec)) { /* folded into its list item */ }
                        else if (visible)
                        {
                            if (rec.Interactive)
                            {
                                keep = true;
                                // Containers that are "interactive" only because they expose a pattern (web
                                // divs with click handlers, panes) are noise when unnamed and large.
                                if (!InteractiveRoles.Contains(rec.Role) && rec.Name.Length == 0)
                                {
                                    long area = (long)rec.Rect.W * rec.Rect.H, clipArea = (long)root.Clip.W * root.Clip.H;
                                    if (area * 6 > clipArea) keep = false;
                                }
                            }
                            else if (rec.Role == "text" && rec.Name.Length > 0)
                            {
                                string an = node.InteractiveName;
                                keep = an == null || (an != rec.Name && an.IndexOf(rec.Name, StringComparison.OrdinalIgnoreCase) < 0);
                            }
                        }
                        if (keep)
                        {
                            rec.Rect = rec.Rect.Intersect(root.Clip);
                            rec.Hwnd = root.Hwnd.ToInt64();
                            rec.Seq = seq++;
                            rec.RootIndex = ri;
                            lock (res.Elements) res.Elements.Add(rec);
                            if (rec.Interactive) interactive++;
                        }
                        // Descend?
                        bool prune = offscreen && (rec.Rect.Empty || !rec.Rect.Intersects(root.Clip));
                        if (prune) continue;
                        if (AtomicRoles.Contains(rec.Role)) continue;
                        if (CollapsibleRoles.Contains(rec.Role) && rec.HasExpand && rec.Expand == ExpandCollapseState.Collapsed) continue;
                        if (node.Depth > 60) continue;
                        string childAnchor = rec.Interactive && rec.Name.Length > 0 ? rec.Name : node.InteractiveName;
                        ElRec item = keep && !web && (rec.Role == "listitem" || rec.Role == "dataitem") ? rec : null;
                        q.Enqueue(new QNode { El = k, InteractiveName = childAnchor, Web = web, Depth = node.Depth + 1, Item = item });
                    }
                }
                // First contact with a Chromium window: its web tree is published asynchronously after
                // the kick. If the page came back (nearly) empty, wait briefly and walk it again.
                int webCount = 0;
                lock (res.Elements) { for (int i = startCount; i < res.Elements.Count; i++) if (res.Elements[i].Web) webCount++; }
                if (!freshKick || attempt >= 3 || webCount >= 3 || deadline - Clock.Ms < 350) break;
                lock (res.Elements) res.Elements.RemoveRange(startCount, res.Elements.Count - startCount);
                interactive = startInteractive;
                Thread.Sleep(150);
                }
            }
        }

        /// Reads text of edits/documents that expose TextPattern but no Value (live calls; bounded).
        public static void FillDocumentText(List<ElRec> els, double deadline)
        {
            int n = 0;
            foreach (var e in els)
            {
                if (n >= 3 || Clock.Ms > deadline) return;
                if (e.Value != null || e.IsPassword || !e.HasText) continue;
                if (e.Role != "edit" && e.Role != "document") continue;
                if (e.Web) continue; // web documents: their content is already in the element list
                n++;
                try
                {
                    var tp = (TextPattern)e.El.GetCurrentPattern(TextPattern.Pattern);
                    string t = tp.DocumentRange.GetText(200);
                    if (!string.IsNullOrEmpty(t)) e.Value = Text.CleanValue(t, 200);
                }
                catch { }
            }
        }

        /// Sorts into reading order: rows top to bottom, left to right within a row. Roots keep their
        /// z-order (front-most first) so an open popup menu lists before the window under it.
        public static List<ElRec> ReadingOrder(List<ElRec> list)
        {
            var byRoot = new SortedDictionary<int, List<ElRec>>();
            foreach (var e in list)
            {
                List<ElRec> l;
                if (!byRoot.TryGetValue(e.RootIndex, out l)) { l = new List<ElRec>(); byRoot[e.RootIndex] = l; }
                l.Add(e);
            }
            var result = new List<ElRec>(list.Count);
            foreach (var kv in byRoot)
            {
                var l = kv.Value;
                l.Sort(delegate (ElRec a, ElRec b)
                {
                    int c = a.Rect.Y.CompareTo(b.Rect.Y);
                    if (c != 0) return c;
                    c = a.Rect.X.CompareTo(b.Rect.X);
                    return c != 0 ? c : a.Seq.CompareTo(b.Seq);
                });
                int i = 0;
                while (i < l.Count)
                {
                    var anchor = l[i];
                    int tol = anchor.Rect.Y + Math.Max(4, Math.Min(anchor.Rect.H, 40) / 2);
                    int j = i + 1;
                    while (j < l.Count && l[j].Rect.Y <= tol) j++;
                    var line = l.GetRange(i, j - i);
                    line.Sort(delegate (ElRec a, ElRec b)
                    {
                        int c = a.Rect.X.CompareTo(b.Rect.X);
                        return c != 0 ? c : a.Seq.CompareTo(b.Seq);
                    });
                    result.AddRange(line);
                    i = j;
                }
            }
            return result;
        }

        /// Trims to maxElements preferring interactive elements (in discovery order), then text.
        public static List<ElRec> Select(List<ElRec> all, int max, out bool trimmed)
        {
            trimmed = false;
            if (all.Count <= max) return all;
            trimmed = true;
            var inter = new List<ElRec>();
            var text = new List<ElRec>();
            foreach (var e in all) (e.Interactive ? inter : text).Add(e);
            var keep = new List<ElRec>(max);
            foreach (var e in inter) { if (keep.Count >= max) break; keep.Add(e); }
            foreach (var e in text) { if (keep.Count >= max) break; keep.Add(e); }
            return keep;
        }

        // --------------------------------------------------------------- store

        sealed class Gen { public long Number; public ElRec[] Els; }
        static readonly List<Gen> gens = new List<Gen>();
        static long genCounter;

        public static long NextGen() { return Interlocked.Increment(ref genCounter); }

        public static void Store(long gen, List<ElRec> els)
        {
            lock (gens)
            {
                gens.Add(new Gen { Number = gen, Els = els.ToArray() });
                while (gens.Count > 3) gens.RemoveAt(0);
            }
        }

        public static ElRec Resolve(long gen, int id)
        {
            lock (gens)
            {
                foreach (var g in gens)
                {
                    if (g.Number != gen) continue;
                    if (id < 1 || id > g.Els.Length) throw new OpException("not_found", "no element " + id + " in gen " + gen);
                    return g.Els[id - 1];
                }
            }
            throw new OpException("stale_element", "snapshot gen " + gen + " is no longer available; take a new snapshot");
        }

        /// Refreshes the element's live rect/state. Throws stale_element when it is gone.
        public static ElRec Refresh(ElRec rec, int timeoutMs)
        {
            ElRec fresh = null;
            bool gone = false;
            bool done = Workers.Uia.Run(delegate
            {
                try
                {
                    var upd = rec.El.GetUpdatedCache(ElementOnly);
                    bool off;
                    fresh = Read(upd, out off);
                    if (fresh != null)
                    {
                        fresh.El = rec.El;
                        fresh.Hwnd = rec.Hwnd;
                        fresh.Web = rec.Web;
                        if (fresh.Rect.Empty) gone = off; // collapsed / scrolled away with no rect
                    }
                }
                catch (ElementNotAvailableException) { gone = true; }
            }, timeoutMs);
            if (!done) throw new OpException("timeout", "the app did not answer UI Automation within " + timeoutMs + " ms");
            if (gone || fresh == null) throw new OpException("stale_element", "element no longer exists; take a new snapshot");
            return fresh;
        }

        /// Runs a pattern action on the UIA worker. Returns "done", "pending" (call still blocked
        /// after the timeout, typically because it opened a modal dialog) or throws.
        public static string RunPattern(Action a, int timeoutMs)
        {
            Exception err = null;
            bool done = Workers.Uia.Run(delegate
            {
                try { a(); }
                catch (Exception e) { err = e; }
            }, timeoutMs);
            if (!done) return "pending";
            if (err != null)
            {
                if (err is ElementNotAvailableException) throw new OpException("stale_element", "element no longer exists");
                throw new OpException("failed", err.GetType().Name + ": " + err.Message);
            }
            return "done";
        }

        public static object Pattern(AutomationElement e, AutomationPattern p)
        {
            return e.GetCurrentPattern(p);
        }

        /// Diagnostics: raw control-view tree (every node, kept or not) of a window, depth-first.
        public static List<object> DebugTree(IntPtr hwnd, int maxNodes, int maxDepth, bool kick)
        {
            var list = new List<object>();
            Workers.Uia.Run(delegate
            {
                if (kick) KickChromium(hwnd);
                AutomationElement rootEl;
                using (ElementOnly.Activate()) { rootEl = AutomationElement.FromHandle(hwnd); }
                var stack = new Stack<KeyValuePair<AutomationElement, int>>();
                stack.Push(new KeyValuePair<AutomationElement, int>(rootEl, 0));
                while (stack.Count > 0 && list.Count < maxNodes)
                {
                    var kv = stack.Pop();
                    bool off;
                    var rec = Read(kv.Key, out off);
                    var j = new JObj();
                    j["d"] = kv.Value;
                    if (rec != null)
                    {
                        j["role"] = rec.Role; j["name"] = rec.Name; j["flags"] = rec.Flags; j["rect"] = rec.Rect.ToJson();
                        j["off"] = off;
                        try { j["cls"] = kv.Key.Current.ClassName; } catch { }
                    }
                    list.Add(j);
                    if (kv.Value >= maxDepth) continue;
                    try
                    {
                        var kids = kv.Key.GetUpdatedCache(Children).CachedChildren;
                        for (int i = kids.Count - 1; i >= 0; i--) stack.Push(new KeyValuePair<AutomationElement, int>(kids[i], kv.Value + 1));
                    }
                    catch (Exception e) { j["err"] = e.GetType().Name; }
                }
            }, 10000);
            return list;
        }

        /// Warms up the managed UIA client (assembly load, JIT, proxies) off the request path.
        public static void Warm()
        {
            Workers.Uia.Run(delegate
            {
                try
                {
                    IntPtr fg = Win.EffectiveForeground();
                    if (fg != IntPtr.Zero)
                    {
                        AutomationElement el;
                        using (ElementOnly.Activate()) { el = AutomationElement.FromHandle(fg); }
                        el.GetUpdatedCache(Children);
                    }
                }
                catch (Exception e) { Log.W("uia warmup: " + e.Message); }
            }, 5000);
        }
    }
}
