/**
 * Element-grounded fast path: "click Save", "switch to the Inbox tab", "check Remember me",
 * "type hello into search" ... resolved against the live element list with no model call.
 * Executes only when exactly one element is clearly the best match; otherwise returns null.
 */
import type { UiElement } from '../../shared/types';
import type { RefEntry } from './refs';
import { quote } from './language';
import { stripFillers } from './fastpath';

export interface ElementPlan {
  lines: string[];
  reply: string;
  status: string;
}

/** Score needed to act, and the lead the best match must have over the runner-up. */
export const MIN_SCORE = 60;
export const MARGIN = 20;

const ROLE_WORDS: Array<[RegExp, string[]]> = [
  [/\s+(?:menu ?item|menu entry)$/, ['menuitem']],
  [/\s+(?:check ?box|tick ?box)$/, ['checkbox']],
  [/\s+(?:radio ?button|radio)$/, ['radiobutton']],
  [/\s+(?:drop ?down|combo ?box|dropdown menu)$/, ['combobox']],
  [/\s+(?:text ?box|text field|input box|input field|field|box|input)$/, ['edit', 'combobox', 'document']],
  [/\s+(?:button|btn)$/, ['button', 'splitbutton']],
  [/\s+tab$/, ['tabitem']],
  [/\s+menu$/, ['menuitem', 'button']],
  [/\s+(?:link|hyperlink)$/, ['hyperlink', 'link']],
  [/\s+(?:option|item|entry)$/, ['listitem', 'menuitem', 'radiobutton', 'treeitem', 'dataitem', 'combobox']],
  [/\s+(?:folder|node)$/, ['treeitem', 'listitem']],
  [/\s+(?:icon|toggle|switch|control)$/, []],
];

const ORDINALS: Record<string, number> = { first: 0, '1st': 0, second: 1, '2nd': 1, third: 2, '3rd': 2, fourth: 3, '4th': 3, fifth: 4, '5th': 4, last: -1 };

/** Roles that open on double-click (Explorer files and folders, desktop icons, list/tree/grid rows). */
const OPENS_ON_DOUBLE_CLICK = new Set(['listitem', 'treeitem', 'dataitem', 'image', 'custom']);

const CLICKABLE = new Set(['button', 'splitbutton', 'menuitem', 'tabitem', 'hyperlink', 'link', 'checkbox', 'radiobutton', 'listitem', 'treeitem', 'dataitem', 'combobox']);

export function normText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/\(?\b(ctrl|alt|shift)\s*\+\s*\S+\)?/g, ' ') // shortcut hints "Save (Ctrl+S)"
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

interface Query {
  name: string;
  roles: string[] | null;
  ordinal: number | null;
}

function parseQuery(raw: string): Query | null {
  let q = raw.trim().toLowerCase().replace(/[.!?]+$/, '');
  let ordinal: number | null = null;
  q = q.replace(/^(?:on|at)\s+/, '').replace(/^(?:the|a|an|my|that|this)\s+/, '');
  const om = /^(first|second|third|fourth|fifth|last|1st|2nd|3rd|4th|5th)\s+/.exec(q);
  if (om) {
    ordinal = ORDINALS[om[1]];
    q = q.slice(om[0].length);
  }
  q = q.replace(/^(?:one|button|tab|link)\s+(?:called|named|labelled|labeled|that says|saying)\s+/, '').replace(/^(?:called|named|labelled|labeled)\s+/, '');
  let roles: string[] | null = null;
  for (const [re, rs] of ROLE_WORDS) {
    const m = re.exec(' ' + q);
    if (m && m.index > 0) {
      const rest = (' ' + q).slice(0, m.index).trim();
      if (rest) {
        q = rest;
        roles = rs.length ? rs : null;
        break;
      }
    }
  }
  q = q.replace(/^["“'](.*)["”']$/, '$1').replace(/\s+(?:on the (?:left|right|top|bottom)|at the (?:top|bottom))$/, '');
  const name = normText(q);
  if (!name) return null;
  // Referential or relational queries need the model.
  if (/\b(it|this|that|these|those|them|other|next to|below|above|under|near|beside|left of|right of)\b/.test(name)) return null;
  if (name.split(' ').length > 7) return null;
  return { name, roles, ordinal };
}

function scoreName(name: string, q: string): number {
  if (!name) return 0;
  if (name === q) return 100;
  const nt = name.split(' ');
  const qt = q.split(' ');
  if (name.startsWith(q + ' ')) return 70 - Math.min(20, (nt.length - qt.length) * 5);
  if (qt.every((w) => nt.includes(w))) return 62 - Math.min(20, (nt.length - qt.length) * 3);
  if (q.length >= 4 && name.includes(q)) return 50;
  return 0;
}

interface Cand {
  e: RefEntry;
  score: number;
}

/** Picks the single clearly-best element for a query, or null (no match / ambiguous). */
export function pickElement(entries: RefEntry[], rawQuery: string, prefer?: (el: UiElement) => boolean): RefEntry | null {
  const q = parseQuery(rawQuery);
  if (!q) return null;
  const cands: Cand[] = [];
  for (const e of entries) {
    const el = e.el;
    if (/d/.test(el.flags)) continue;
    if (q.roles && !q.roles.includes(el.role)) continue;
    let s = Math.max(scoreName(normText(el.name), q.name), el.value && (el.role === 'edit' || el.role === 'combobox') ? scoreName(normText(el.value), q.name) - 15 : 0);
    if (!s) continue;
    if (CLICKABLE.has(el.role) || el.role === 'edit') s += 5;
    if (el.role === 'text' || el.role === 'image') s -= 15;
    if (prefer && prefer(el)) s += 10;
    cands.push({ e, score: s });
  }
  if (!cands.length) return null;
  // A role word names a primary role ("view menu" -> menuitem): prefer it when present.
  if (q.roles && q.roles.length > 1 && cands.some((c) => c.e.el.role === q.roles![0])) {
    for (let i = cands.length - 1; i >= 0; i--) if (cands[i].e.el.role !== q.roles[0]) cands.splice(i, 1);
  }
  cands.sort((a, b) => b.score - a.score);
  const best = cands[0];
  if (best.score < MIN_SCORE) return null;
  if (q.ordinal !== null) {
    const top = cands.filter((c) => c.score >= best.score - 5).map((c) => c.e);
    // Reading order: top-to-bottom, then left-to-right.
    top.sort((a, b) => (Math.abs(a.el.rect.y - b.el.rect.y) > 8 ? a.el.rect.y - b.el.rect.y : a.el.rect.x - b.el.rect.x));
    const i = q.ordinal < 0 ? top.length - 1 : q.ordinal;
    if (i >= top.length || top.length < 2) return q.ordinal === 0 && top.length === 1 ? top[0] : null;
    return top[i];
  }
  const second = cands[1];
  if (second && best.score - second.score < MARGIN) return null;
  return best.e;
}

function nm(e: RefEntry): string {
  const n = (e.el.name || e.el.value || e.el.role).replace(/\s+/g, ' ').trim();
  return n.length > 40 ? n.slice(0, 39) + '…' : n;
}

/** Matches an element-level command against the current list. */
export function matchElementCommand(raw: string, entries: RefEntry[]): ElementPlan | null {
  const s = stripFillers(raw);
  if (!s || s.length > 140) return null;
  const l = s.toLowerCase();
  if (/\b(if|unless|when|until|after|before|and then|then)\b/.test(l)) return null;

  // type <text> in/into <field>
  let m = /^(?:type|enter|write|put|fill in|input)\s+(.+?)\s+(?:in|into|in the|inside)\s+(?:the\s+)?(.+?)$/is.exec(s);
  if (m) {
    let text = m[1].trim();
    const qm = /^["“'](.*)["”']$/s.exec(text);
    if (qm) text = qm[1];
    const field = pickElement(entries, m[2], (el) => el.role === 'edit' || el.role === 'combobox' || el.role === 'document');
    if (!field || !['edit', 'combobox', 'document'].includes(field.el.role)) return null;
    if (/p/.test(field.el.flags)) return null; // passwords go through the model path with its checks
    return { lines: [`type ${field.ref} ${quote(text)}`], reply: `Typed it into ${nm(field)}.`, status: `Typing into ${nm(field)}` };
  }

  // clear <field>
  m = /^(?:clear|empty|erase)\s+(?:out\s+)?(?:the\s+)?(.+?)$/.exec(l);
  if (m) {
    const field = pickElement(entries, m[1], (el) => el.role === 'edit');
    if (!field || field.el.role !== 'edit' || !/v/.test(field.el.flags) || /p/.test(field.el.flags)) return null;
    return { lines: [`set ${field.ref} ""`], reply: `Cleared ${nm(field)}.`, status: `Clearing ${nm(field)}` };
  }

  // check / uncheck / toggle
  m = /^(check|tick|enable|turn on|uncheck|untick|disable|turn off|toggle)\s+(?:the\s+)?(.+?)$/.exec(l);
  if (m) {
    const want = /^(check|tick|enable|turn on)$/.test(m[1]) ? true : /^(uncheck|untick|disable|turn off)$/.test(m[1]) ? false : null;
    const box = pickElement(entries, m[2], (el) => el.role === 'checkbox' || /t/.test(el.flags));
    if (!box) return null;
    if (box.el.role !== 'checkbox' && !/t/.test(box.el.flags)) return null;
    const on = /c/.test(box.el.flags);
    if (want !== null && on === want) return { lines: [], reply: `${nm(box)} is already ${want ? 'on' : 'off'}.`, status: '' };
    return { lines: [`click ${box.ref}`], reply: `${want === null ? 'Toggled' : want ? 'Turned on' : 'Turned off'} ${nm(box)}.`, status: `Toggling ${nm(box)}` };
  }

  // expand / collapse
  m = /^(expand|collapse|open up|close up)\s+(?:the\s+)?(.+?)$/.exec(l);
  if (m) {
    const want = m[1] === 'expand' || m[1] === 'open up';
    const node = pickElement(entries, m[2], (el) => /e/.test(el.flags));
    if (!node || !/e/.test(node.el.flags)) return null;
    const open = /x/.test(node.el.flags);
    if (open === want) return { lines: [], reply: `${nm(node)} is already ${want ? 'expanded' : 'collapsed'}.`, status: '' };
    return { lines: [`click ${node.ref}`], reply: `${want ? 'Expanded' : 'Collapsed'} ${nm(node)}.`, status: `${want ? 'Expanding' : 'Collapsing'} ${nm(node)}` };
  }

  // double / right click
  m = /^(double[ -]?click|right[ -]?click)\s+(?:on\s+)?(.+?)$/.exec(l);
  if (m) {
    const e = pickElement(entries, m[2]);
    if (!e) return null;
    const dbl = m[1].startsWith('double');
    return { lines: [`${dbl ? 'dclick' : 'rclick'} ${e.ref}`], reply: `${dbl ? 'Double-clicked' : 'Right-clicked'} ${nm(e)}.`, status: `${dbl ? 'Double-clicking' : 'Right-clicking'} ${nm(e)}` };
  }

  // switch to the X tab
  m = /^(?:switch|go|change|flip) (?:over )?to (?:the )?(.+? tab)$/.exec(l);
  if (m) {
    const e = pickElement(entries, m[1]);
    if (!e) return null;
    return { lines: [`click ${e.ref}`], reply: `Switched to ${nm(e)}.`, status: `Opening ${nm(e)}` };
  }

  // focus X (an element, e.g. the search box)
  m = /^(?:focus|focus on|go to|jump to|put the cursor in|click in|click into)\s+(?:the\s+)?(.+?)$/.exec(l);
  if (m && /\b(box|field|input|search|bar)\b/.test(m[1])) {
    const e = pickElement(entries, m[1], (el) => el.role === 'edit' || el.role === 'combobox');
    if (!e) return null;
    return { lines: [`click ${e.ref}`], reply: `Focused ${nm(e)}.`, status: `Focusing ${nm(e)}` };
  }

  // click / press / select / choose / open X
  m = /^(?:click|click on|press|tap|tap on|hit|select|choose|pick|open|go to|activate)\s+(.+?)$/.exec(l);
  if (m) {
    const e = pickElement(entries, m[1]);
    if (!e) return null;
    if (e.el.role === 'edit' || e.el.role === 'document') {
      if (!/^(click|tap|select)/.test(l)) return null;
    }
    // "open budget-2024": a file, folder, list/tree item or desktop icon opens on double-click
    // (a single click only selects it).
    if (/^open\b/.test(l) && OPENS_ON_DOUBLE_CLICK.has(e.el.role)) {
      return { lines: [`dclick ${e.ref}`], reply: `Opened ${nm(e)}.`, status: `Opening ${nm(e)}` };
    }
    if (/^(select|choose|pick)\b/.test(l)) return { lines: [`click ${e.ref}`], reply: `Selected ${nm(e)}.`, status: `Selecting ${nm(e)}` };
    return { lines: [`click ${e.ref}`], reply: `Clicked ${nm(e)}.`, status: `Clicking ${nm(e)}` };
  }
  return null;
}
