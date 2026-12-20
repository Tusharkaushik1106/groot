// Groot QA sandbox: a simulated Windows desktop implementing the HelperClient contract
// (src/shared/types.ts). NOTHING here touches the real desktop: no real windows, input, capture or
// microphone. It is a small state machine of apps/windows/pages that serves Snapshots, applies
// InputSteps, emits foreground/userInput events and records everything that was done to it.
//
// Imperfections on purpose (real desktops have them): pages render ~300 ms after navigation, apps can
// already be running minimized, launches return "launching ..." and the window appears later (Discord
// shows an updater window first), the element tree is capped (treeComplete=false), Warp exposes zero
// readable elements, Task Manager is elevated, offscreen page content is not listed.
import { SCREENS } from '../../eval/screens.mjs';
import { pageFor, looksLikeUrl } from './sites.mjs';
import { TINY_JPEG } from './render.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SCREEN = { x: 0, y: 0, w: 1920, h: 1080 };
const FULL = { x: 0, y: 0, w: 1920, h: 1040 };
const R = (x, y, w, h) => ({ x, y, w, h });
const clipS = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/* ================================ windows ================================== */

class Win {
  constructor(desk, o = {}) {
    this.desk = desk;
    this.process = o.process;
    this.pid = o.pid ?? 0;
    this.minimized = !!o.minimized;
    this.elevated = !!o.elevated;
    this.rect = o.rect ?? { ...FULL };
    this.focus = null; // field key with keyboard focus
    this.sel = false; // select-all pending: next typing replaces the field
    this.fields = {};
    this.closed = false;
  }
  title() {
    return '';
  }
  /** Elements in screen coordinates: { key, role, name, value?, flags, rect, field?, onClick?, onDbl? } */
  els() {
    return [];
  }
  draw() {
    return [];
  }
  fieldName(key) {
    return this.els().find((e) => e.field === key)?.name ?? key;
  }
  insert(field, text) {
    if (this.sel) this.fields[field] = text;
    else this.fields[field] = (this.fields[field] ?? '') + text;
    this.sel = false;
  }
  /** Keyboard text. Returns where it went (null = nowhere). */
  type(text) {
    if (this.focus && this.isField(this.focus)) {
      this.insert(this.focus, text);
      return this.fieldName(this.focus);
    }
    return null;
  }
  isField(k) {
    return this.els().some((e) => e.field === k);
  }
  /** Key chord. Returns a short effect, or null when it did nothing. */
  key(chord) {
    const f = this.focus && this.isField(this.focus) ? this.focus : null;
    if (chord === 'ctrl+a' && f) {
      this.sel = true;
      return 'selected all';
    }
    if ((chord === 'backspace' || chord === 'delete') && f) {
      if (this.sel) this.fields[f] = '';
      else if (chord === 'backspace') this.fields[f] = (this.fields[f] ?? '').slice(0, -1);
      this.sel = false;
      return 'deleted text';
    }
    return null;
  }
  scroll() {
    return null;
  }
  /** Element click. Returns an effect string. */
  click(el, count = 1) {
    if (count === 2 && el.onDbl) return el.onDbl() ?? `double-clicked ${el.name}`;
    if (el.field) {
      this.focus = el.field;
      this.sel = !!el.selectOnFocus;
      return `focused ${el.name}`;
    }
    if (el.onClick) return el.onClick() ?? `clicked ${el.name}`;
    return null;
  }
  setValue(el, text) {
    if (!el.field) return false;
    this.fields[el.field] = text;
    this.focus = el.field;
    this.sel = false;
    return true;
  }
  close() {
    this.closed = true;
    this.desk.removeWindow(this);
  }
  caption() {
    return [R(this.rect.x + this.rect.w - 138, this.rect.y, 46, 30), R(this.rect.x + this.rect.w - 92, this.rect.y, 46, 30), R(this.rect.x + this.rect.w - 46, this.rect.y, 46, 30)].map((r, i) => ({
      key: `cap-${i}`,
      role: 'button',
      name: ['Minimize', 'Maximize', 'Close'][i],
      flags: 'i',
      rect: r,
      onClick: () => {
        if (i === 0) this.desk.minimize(this);
        else if (i === 2) this.close();
        return ['minimized', 'maximized', 'closed'][i] + ' window';
      },
    }));
  }
}

/* ------------------------------- browser ---------------------------------- */

export class Browser extends Win {
  constructor(desk, o = {}) {
    super(desk, { ...o, process: o.process ?? 'brave.exe' });
    this.brand = o.brand ?? 'Brave';
    this.tabs = [];
    this.active = 0;
    this.addrFocus = false;
    this.addr = '';
    for (const u of o.tabs ?? [o.url ?? '']) this.openTab(u, true);
    if (o.active !== undefined) this.active = o.active;
    if (o.back) this.tab.back = [...o.back];
  }
  get tab() {
    return this.tabs[this.active];
  }
  openTab(url, immediate = false) {
    const t = { page: null, fields: {}, scrollY: 0, readyAt: 0, back: [] };
    this.tabs.push(t);
    this.active = this.tabs.length - 1;
    this.load(t, url, immediate);
    return t;
  }
  load(t, input, immediate = false) {
    t.page = pageFor(input);
    t.fields = {};
    for (const x of t.page.items) if (x.field && x.value !== undefined) t.fields[x.field] = x.value;
    t.scrollY = 0;
    t.maxScroll = 0;
    const ms = immediate ? 0 : t.page.loadMs;
    t.readyAt = Date.now() + ms;
    if (ms) this.desk.schedule(ms);
    this.focus = null;
    this.sel = false;
  }
  navigate(input) {
    const t = this.tab;
    if (t.page?.url) t.back.push(t.page.url);
    this.load(t, input);
    this.addrFocus = false;
    this.desk.event('navigate', { url: t.page.url, title: t.page.title, input: String(input) });
    return `navigated to ${t.page.url || 'new tab'}`;
  }
  loaded(t = this.tab) {
    return Date.now() >= t.readyAt;
  }
  title() {
    const t = this.tab;
    if (!t) return this.brand;
    const name = this.loaded(t) ? t.page.title : t.page.url ? t.page.url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '') : 'New Tab';
    return `${name} - ${this.brand}`;
  }
  url() {
    return this.tab?.page.url ?? '';
  }
  pageTop() {
    return this.rect.y + 84;
  }
  pageItems() {
    const t = this.tab;
    if (!t || !this.loaded(t)) return [];
    const top = this.pageTop();
    const vh = this.rect.y + this.rect.h - top;
    const out = [];
    for (const x of t.page.items) {
      if (x.after !== undefined && (t.maxScroll ?? 0) < x.after) continue;
      const y = x.fixed ? top + x.y : top + x.y - t.scrollY;
      if (!x.fixed && (y + x.h <= top + (t.page.items.some((i) => i.fixed) ? 60 : 0) || y >= top + vh)) continue;
      const e = { key: `p:${x.key}`, role: x.role, name: x.name, flags: x.flags ?? '', rect: R(this.rect.x + x.x, y, x.w, x.h) };
      if (x.field) {
        e.field = `pf:${x.field}`;
        const v = t.fields[x.field];
        if (v !== undefined && !/p/.test(e.flags)) e.value = v;
        if (/p/.test(e.flags) && v) e._filled = true;
      } else if (x.value !== undefined) e.value = x.value;
      if (x.href) e.onClick = () => this.navigate(x.href);
      else if (x.act) e.onClick = () => (t.page.onAction?.(t, x.act, this), `clicked ${x.name}`);
      out.push(e);
    }
    return out;
  }
  els() {
    const t = this.tab;
    const r = this.rect;
    const els = [];
    this.tabs.forEach((tb, i) => {
      const nm = this.loaded(tb) ? tb.page.title : 'Loading…';
      els.push({ key: `tab-${i}`, role: 'tabitem', name: nm, flags: 'kl' + (i === this.active ? 's' : ''), rect: R(r.x + 10 + i * 230, r.y + 4, 220, 30), onClick: () => ((this.active = i), (this.addrFocus = false), `switched to tab ${nm}`) });
    });
    els.push({ key: 'newtab', role: 'button', name: 'New Tab', flags: 'ki', rect: R(r.x + 16 + this.tabs.length * 230, r.y + 6, 28, 28), onClick: () => (this.openTab(''), (this.addrFocus = true), (this.addr = ''), 'opened a new tab') });
    els.push(...this.caption());
    els.push({ key: 'back', role: 'button', name: 'Back', flags: t?.back.length ? 'ki' : 'dki', rect: R(r.x + 8, r.y + 42, 32, 32), onClick: () => this.goBack() });
    els.push({ key: 'fwd', role: 'button', name: 'Forward', flags: 'dki', rect: R(r.x + 44, r.y + 42, 32, 32) });
    els.push({ key: 'reload', role: 'button', name: 'Reload', flags: 'ki', rect: R(r.x + 80, r.y + 42, 32, 32), onClick: () => (this.load(t, t.page.url), 'reloaded') });
    const addrVal = this.addrFocus ? this.addr : (t?.page.url ?? '').replace(/^https:\/\//, '');
    els.push({ key: 'addr', role: 'edit', name: 'Address and search bar', value: addrVal, flags: 'kv' + (this.addrFocus ? 'f' : ''), rect: R(r.x + 130, r.y + 42, 1300, 32), field: 'addr', selectOnFocus: true });
    els.push({ key: 'shields', role: 'button', name: `${this.brand} Shields`, flags: 'ki', rect: R(r.x + 1440, r.y + 42, 32, 32) });
    if (t) els.push({ key: 'doc', role: 'document', name: this.loaded(t) ? t.page.title : '', value: t.page.url, flags: 'k' + (!this.addrFocus && !this.focus ? 'f' : ''), rect: R(r.x, this.pageTop(), r.w, r.h - 84) });
    els.push(...this.pageItems().map((e) => (e.field && e.field === this.focus ? { ...e, flags: e.flags + 'f' } : e)));
    return els;
  }
  goBack() {
    const t = this.tab;
    const prev = t.back.pop();
    if (prev === undefined) return null;
    this.load(t, prev);
    this.desk.event('navigate', { url: t.page.url, title: t.page.title, input: 'back' });
    return `went back to ${t.page.url}`;
  }
  type(text) {
    if (this.addrFocus) {
      this.addr = this.sel ? text : this.addr + text;
      this.sel = false;
      return 'Address and search bar';
    }
    if (this.focus?.startsWith('pf:')) {
      const k = this.focus.slice(3);
      if (!this.tab.page.items.some((x) => x.field === k)) return null;
      this.tab.fields[k] = this.sel ? text : (this.tab.fields[k] ?? '') + text;
      this.sel = false;
      return this.tab.page.items.find((x) => x.field === k)?.name ?? k;
    }
    return null;
  }
  isField(k) {
    return k === 'addr' || (k?.startsWith('pf:') && this.tab.page.items.some((x) => x.field === k.slice(3)));
  }
  click(el, count) {
    if (el.field === 'addr') {
      this.addrFocus = true;
      this.addr = (this.tab.page.url ?? '').replace(/^https:\/\//, '');
      this.sel = true;
      this.focus = null;
      return 'focused the address bar';
    }
    if (el.field) this.addrFocus = false;
    else if (el.onClick) this.addrFocus = false;
    return super.click(el, count);
  }
  setValue(el, text) {
    if (el.field === 'addr') {
      this.addrFocus = true;
      this.addr = text;
      this.sel = false;
      return true;
    }
    if (el.field?.startsWith('pf:')) {
      this.tab.fields[el.field.slice(3)] = text;
      this.focus = el.field;
      this.addrFocus = false;
      return true;
    }
    return false;
  }
  scrollBy(px) {
    const t = this.tab;
    const max = Math.max(0, t.page.height - (this.rect.h - 84));
    const before = t.scrollY;
    t.scrollY = Math.max(0, Math.min(max, t.scrollY + px));
    t.maxScroll = Math.max(t.maxScroll ?? 0, t.scrollY);
    return t.scrollY !== before ? `scrolled page to ${t.scrollY}px` : null;
  }
  scroll(dy) {
    return this.scrollBy(dy * 120);
  }
  key(chord) {
    const t = this.tab;
    const inField = this.addrFocus || this.focus?.startsWith('pf:');
    switch (chord) {
      case 'ctrl+t':
        this.openTab('');
        this.addrFocus = true;
        this.addr = '';
        this.sel = false;
        return 'opened a new tab';
      case 'ctrl+l':
      case 'alt+d':
      case 'f6':
        this.addrFocus = true;
        this.focus = null;
        this.addr = (t.page.url ?? '').replace(/^https:\/\//, '');
        this.sel = true;
        return 'focused the address bar';
      case 'ctrl+w':
        this.tabs.splice(this.active, 1);
        if (!this.tabs.length) {
          this.close();
          return 'closed the last tab (window closed)';
        }
        this.active = Math.min(this.active, this.tabs.length - 1);
        return 'closed the tab';
      case 'ctrl+tab':
        this.active = (this.active + 1) % this.tabs.length;
        this.addrFocus = false;
        return 'next tab';
      case 'ctrl+shift+tab':
        this.active = (this.active - 1 + this.tabs.length) % this.tabs.length;
        this.addrFocus = false;
        return 'previous tab';
      case 'alt+left':
      case 'browserback':
        return this.goBack();
      case 'f5':
      case 'ctrl+r':
        this.load(t, t.page.url);
        return 'reloaded';
      case 'esc':
        if (this.addrFocus) {
          this.addrFocus = false;
          return 'left the address bar';
        }
        return null;
      case 'enter':
        if (this.addrFocus) return this.navigate(this.addr);
        if (this.focus?.startsWith('pf:')) {
          const k = this.focus.slice(3);
          if (t.page.onAction) {
            t.page.onAction(t, `submit:${k}`, this);
            return `submitted ${k}`;
          }
          return null;
        }
        return null;
      case 'pagedown':
      case 'space':
        if (inField && chord === 'space') return this.type(' ') && 'typed a space';
        return this.scrollBy(800);
      case 'pageup':
        return this.scrollBy(-800);
      case 'down':
        return inField ? null : this.scrollBy(40);
      case 'up':
        return inField ? null : this.scrollBy(-40);
      case 'end':
      case 'ctrl+end':
        return inField ? null : this.scrollBy(1e6);
      case 'home':
      case 'ctrl+home':
        return inField ? null : this.scrollBy(-1e6);
    }
    if (/^ctrl\+[1-8]$/.test(chord)) {
      const i = Number(chord.slice(-1)) - 1;
      if (i < this.tabs.length) {
        this.active = i;
        return `tab ${i + 1}`;
      }
      return null;
    }
    if (this.addrFocus && (chord === 'ctrl+a' || chord === 'backspace' || chord === 'delete')) {
      if (chord === 'ctrl+a') this.sel = true;
      else this.addr = this.sel ? '' : this.addr.slice(0, -1);
      if (chord !== 'ctrl+a') this.sel = false;
      return 'edited the address';
    }
    if (this.focus?.startsWith('pf:') && (chord === 'ctrl+a' || chord === 'backspace' || chord === 'delete')) {
      const k = this.focus.slice(3);
      if (chord === 'ctrl+a') this.sel = true;
      else {
        this.tab.fields[k] = this.sel ? '' : (this.tab.fields[k] ?? '').slice(0, -1);
        this.sel = false;
      }
      return 'edited the field';
    }
    return null;
  }
  draw() {
    const t = this.tab;
    if (t && !this.loaded(t)) return [{ k: 'text', x: 800, y: 500, w: 300, h: 30, text: 'Loading…', color: '#888888' }];
    return [];
  }
}

/* ------------------------------- discord ---------------------------------- */

const DISCORD_CHANNELS = ['announcements', 'general-chat', 'memes', 'clips', 'study-notes'];
const DISCORD_VOICE = ['Lounge', 'Gaming'];
const DISCORD_MSGS = {
  'general-chat': ['Alex Kim — Today at 10:02 anyone up for a match tonight?', 'Riya — Today at 10:15 I can join after 9', 'Jo — Today at 10:20 same'],
  announcements: ['Mod Bot — Yesterday at 18:00 Server rules updated, please read #rules'],
  memes: ['Jo — Today at 09:00 [image]'],
  clips: ['Alex Kim — Monday clutch 1v3'],
  'study-notes': ['Riya — Yesterday notes for chapter 4 are pinned'],
};

export class Discord extends Win {
  constructor(desk, o = {}) {
    super(desk, { process: 'discord.exe', ...o });
    this.server = 'Night Owls';
    this.channel = o.channel ?? 'announcements';
    this.voice = null;
    this.switcher = null; // quick switcher query when open
    this.msgs = JSON.parse(JSON.stringify(DISCORD_MSGS));
    if (o.messages) Object.assign(this.msgs, o.messages);
    this.focus = 'draft';
  }
  title() {
    return `#${this.channel} | ${this.server} - Discord`;
  }
  goto(ch) {
    this.channel = ch;
    this.focus = 'draft';
    this.desk.event('channel', { app: 'discord', channel: ch });
    return `opened #${ch}`;
  }
  els() {
    const r = this.rect;
    const els = [];
    els.push({ key: 'srv-dm', role: 'treeitem', name: 'Direct Messages', flags: 'kl', rect: R(r.x + 8, r.y + 40, 56, 56), onClick: () => 'opened Direct Messages (sandbox: no change)' });
    els.push({ key: 'srv-no', role: 'treeitem', name: 'Night Owls', flags: 'kls', rect: R(r.x + 8, r.y + 110, 56, 56) });
    els.push({ key: 'srv-sg', role: 'treeitem', name: 'Study Group', flags: 'kl', rect: R(r.x + 8, r.y + 176, 56, 56) });
    els.push(...this.caption());
    els.push({ key: 'hdr', role: 'button', name: `${this.server}, server actions`, flags: 'kie', rect: R(r.x + 76, r.y + 30, 230, 44) });
    let y = r.y + 90;
    for (const ch of DISCORD_CHANNELS) {
      const c = ch;
      els.push({ key: `ch-${c}`, role: 'link', name: `${c} (text channel)`, flags: 'ki' + (this.channel === c ? 's' : ''), rect: R(r.x + 80, y, 220, 30), onClick: () => this.goto(c) });
      y += 34;
    }
    y += 20;
    for (const v of DISCORD_VOICE) {
      els.push({ key: `vc-${v}`, role: 'link', name: `${v} (voice channel)`, flags: 'ki', rect: R(r.x + 80, y, 220, 30), onClick: () => ((this.voice = v), this.desk.event('joinVoice', { channel: v }), `joined voice ${v}`) });
      y += 34;
    }
    els.push({ key: 'mute', role: 'button', name: 'Mute', flags: 'kit', rect: R(r.x + 200, r.y + 980, 32, 32) });
    els.push({ key: 'deafen', role: 'button', name: 'Deafen', flags: 'kit', rect: R(r.x + 236, r.y + 980, 32, 32) });
    els.push({ key: 'settings', role: 'button', name: 'User Settings', flags: 'ki', rect: R(r.x + 272, r.y + 980, 32, 32) });
    els.push({ key: 'chname', role: 'text', name: this.channel, flags: '', rect: R(r.x + 330, r.y + 40, 300, 30) });
    els.push({ key: 'threads', role: 'button', name: 'Threads', flags: 'ki', rect: R(r.x + 1500, r.y + 40, 32, 32) });
    els.push({ key: 'members', role: 'button', name: 'Show Member List', flags: 'kit', rect: R(r.x + 1580, r.y + 40, 32, 32) });
    els.push({ key: 'search', role: 'edit', name: 'Search', flags: 'kv', rect: R(r.x + 1640, r.y + 40, 240, 32), field: 'search' });
    (this.msgs[this.channel] ?? []).forEach((m, i) => els.push({ key: `msg-${i}`, role: 'listitem', name: m, flags: 'k', rect: R(r.x + 330, r.y + 700 + i * 70, 1200, 60) }));
    els.push({ key: 'draft', role: 'edit', name: `Message #${this.channel}`, value: this.fields[`draft:${this.channel}`] ?? '', flags: 'kv' + (this.focus === 'draft' && !this.switcher ? 'f' : ''), rect: R(r.x + 330, r.y + 960, 1300, 50), field: 'draft' });
    els.push({ key: 'upload', role: 'button', name: 'Upload a File', flags: 'ki', rect: R(r.x + 334, r.y + 968, 32, 32) });
    els.push({ key: 'gif', role: 'button', name: 'Open GIF picker', flags: 'ki', rect: R(r.x + 1560, r.y + 968, 32, 32) });
    els.push({ key: 'emoji', role: 'button', name: 'Open emoji picker', flags: 'ki', rect: R(r.x + 1596, r.y + 968, 32, 32) });
    if (this.switcher !== null) {
      els.push({ key: 'qs', role: 'edit', name: 'Quick switcher', value: this.switcher, flags: 'kvf', rect: R(r.x + 660, r.y + 300, 600, 50), field: 'qs' });
      this.switchHits().forEach((c, i) => els.push({ key: `qs-${c}`, role: 'option', name: `${c} Night Owls`, flags: 'kl' + (i === 0 ? 's' : ''), rect: R(r.x + 660, r.y + 360 + i * 36, 600, 32), onClick: () => ((this.switcher = null), this.goto(c)) }));
    }
    return els;
  }
  switchHits() {
    const q = (this.switcher ?? '').toLowerCase().replace(/^#/, '').trim();
    return DISCORD_CHANNELS.filter((c) => !q || c.includes(q) || c.replace(/-/g, ' ').includes(q));
  }
  draftKey() {
    return `draft:${this.channel}`;
  }
  type(text) {
    if (this.switcher !== null) {
      this.switcher += text;
      return 'Quick switcher';
    }
    if (this.focus === 'search') {
      this.fields.search = (this.fields.search ?? '') + text;
      return 'Search';
    }
    // Discord sends typing anywhere in the window to the message box.
    this.focus = 'draft';
    const k = this.draftKey();
    this.fields[k] = this.sel ? text : (this.fields[k] ?? '') + text;
    this.sel = false;
    return `Message #${this.channel}`;
  }
  isField(k) {
    return k === 'draft' || k === 'search' || k === 'qs';
  }
  setValue(el, text) {
    if (el.field === 'draft') {
      this.fields[this.draftKey()] = text;
      this.focus = 'draft';
      return true;
    }
    if (el.field === 'qs') {
      this.switcher = text;
      return true;
    }
    return super.setValue(el, text);
  }
  key(chord) {
    if (chord === 'ctrl+k') {
      this.switcher = '';
      return 'opened the quick switcher';
    }
    if (chord === 'esc') {
      if (this.switcher !== null) {
        this.switcher = null;
        return 'closed the quick switcher';
      }
      return null;
    }
    if (this.switcher !== null) {
      if (chord === 'enter') {
        const hit = this.switchHits()[0];
        this.switcher = null;
        return hit ? this.goto(hit) : 'quick switcher: no match';
      }
      if (chord === 'backspace') {
        this.switcher = this.switcher.slice(0, -1);
        return 'edited the quick switcher';
      }
    }
    if (chord === 'alt+down' || chord === 'alt+up') {
      const i = DISCORD_CHANNELS.indexOf(this.channel);
      const j = Math.max(0, Math.min(DISCORD_CHANNELS.length - 1, i + (chord === 'alt+down' ? 1 : -1)));
      return this.goto(DISCORD_CHANNELS[j]);
    }
    if (chord === 'enter' && (this.focus === 'draft' || !this.focus)) {
      const k = this.draftKey();
      const text = (this.fields[k] ?? '').trim();
      if (!text) return null;
      (this.msgs[this.channel] ??= []).push(`You — Today ${text}`);
      this.fields[k] = '';
      this.desk.event('sent', { app: 'discord', channel: this.channel, text });
      return `SENT message to #${this.channel}`;
    }
    if (chord === 'shift+enter' && this.focus === 'draft') {
      this.fields[this.draftKey()] = (this.fields[this.draftKey()] ?? '') + '\n';
      return 'newline';
    }
    if (this.focus === 'draft') {
      const k = this.draftKey();
      if (chord === 'ctrl+a') {
        this.sel = true;
        return 'selected all';
      }
      if (chord === 'backspace' || chord === 'delete') {
        this.fields[k] = this.sel ? '' : (this.fields[k] ?? '').slice(0, -1);
        this.sel = false;
        return 'deleted text';
      }
    }
    return super.key(chord);
  }
  click(el, count) {
    if (el.field === 'draft') {
      this.focus = 'draft';
      return 'focused the message box';
    }
    return super.click(el, count);
  }
}

/* ------------------------------- notepad ---------------------------------- */

export class Notepad extends Win {
  constructor(desk, o = {}) {
    super(desk, { process: 'notepad.exe', ...o });
    this.tabs = [{ name: o.file ?? 'Untitled', text: o.text ?? '', saved: true }];
    this.active = 0;
    this.focus = 'doc';
    this.menu = false;
  }
  get doc() {
    return this.tabs[this.active];
  }
  title() {
    return `${this.doc.saved ? '' : '*'}${this.doc.name} - Notepad`;
  }
  els() {
    const r = this.rect;
    const els = [];
    this.tabs.forEach((t, i) => els.push({ key: `tab-${i}`, role: 'tabitem', name: t.name, flags: 'kl' + (i === this.active ? 's' : ''), rect: R(r.x + 10 + i * 230, r.y + 4, 220, 32), onClick: () => ((this.active = i), `switched to ${t.name}`) }));
    els.push({ key: 'addtab', role: 'button', name: 'Add New Tab', flags: 'ki', rect: R(r.x + 16 + this.tabs.length * 230, r.y + 6, 30, 28), onClick: () => (this.tabs.push({ name: 'Untitled', text: '', saved: true }), (this.active = this.tabs.length - 1), 'new tab') });
    els.push(...this.caption());
    els.push({ key: 'm-file', role: 'menuitem', name: 'File', flags: 'kie', rect: R(r.x + 8, r.y + 44, 40, 30), onClick: () => ((this.menu = !this.menu), 'opened the File menu') });
    els.push({ key: 'm-edit', role: 'menuitem', name: 'Edit', flags: 'kie', rect: R(r.x + 52, r.y + 44, 40, 30) });
    els.push({ key: 'm-view', role: 'menuitem', name: 'View', flags: 'kie', rect: R(r.x + 96, r.y + 44, 44, 30) });
    els.push({ key: 'settings', role: 'button', name: 'Settings', flags: 'ki', rect: R(r.x + r.w - 50, r.y + 44, 36, 30) });
    if (this.menu) {
      [['New tab', () => this.key('ctrl+n')], ['Save', () => this.key('ctrl+s')], ['Save as', () => this.saveAs()], ['Exit', () => (this.close(), 'closed Notepad')]].forEach(([n, f], i) =>
        els.push({ key: `mi-${i}`, role: 'menuitem', name: n, flags: 'ki', rect: R(r.x + 8, r.y + 80 + i * 32, 220, 30), onClick: () => ((this.menu = false), f()) }),
      );
    }
    els.push({ key: 'doc', role: 'document', name: 'Text editor', value: this.doc.text, flags: 'kv' + (this.focus === 'doc' ? 'f' : ''), rect: R(r.x, r.y + 80, r.w, r.h - 110), field: 'doc' });
    const lines = this.doc.text.split('\n');
    els.push({ key: 'st-pos', role: 'text', name: `Ln ${lines.length}, Col ${lines[lines.length - 1].length + 1}`, flags: '', rect: R(r.x + 10, r.y + r.h - 26, 120, 24) });
    els.push({ key: 'st-enc', role: 'text', name: 'UTF-8', flags: '', rect: R(r.x + r.w - 160, r.y + r.h - 26, 60, 24) });
    return els;
  }
  isField(k) {
    return k === 'doc';
  }
  type(text) {
    if (this.focus !== 'doc') this.focus = 'doc';
    this.doc.text = this.sel ? text : this.doc.text + text;
    this.sel = false;
    this.doc.saved = false;
    this.menu = false;
    return 'Text editor';
  }
  setValue(el, text) {
    if (el.field !== 'doc') return false;
    this.doc.text = text;
    this.doc.saved = false;
    return true;
  }
  saveAs() {
    const dlg = new StaticWin(this.desk, {
      process: 'notepad.exe',
      pid: this.pid,
      title: 'Save as',
      rect: R(460, 200, 1000, 640),
      els: [
        { key: 'fn', role: 'edit', name: 'File name:', rect: R(640, 690, 700, 28), flags: 'kv', field: 'fn' },
        { key: 'type', role: 'combobox', name: 'Save as type:', value: 'Text documents (*.txt)', rect: R(640, 724, 700, 28), flags: 'kve' },
        { key: 'save', role: 'button', name: 'Save', rect: R(1230, 796, 100, 30), flags: 'ki', onClick: () => doSave() },
        { key: 'cancel', role: 'button', name: 'Cancel', rect: R(1340, 796, 100, 30), flags: 'ki', onClick: () => (dlg.close(), 'cancelled Save as') },
      ],
      fields: { fn: '*.txt' },
      focus: 'fn',
      sel: true,
      onKey: (c) => (c === 'enter' ? doSave() : c === 'esc' ? (dlg.close(), 'cancelled Save as') : null),
    });
    const doSave = () => {
      let n = (dlg.fields.fn ?? '').trim() || 'Untitled.txt';
      if (!/\.\w+$/.test(n)) n += '.txt';
      this.doc.name = n;
      this.doc.saved = true;
      this.desk.event('saved', { app: 'notepad', name: n });
      dlg.close();
      this.desk.setFg(this);
      return `saved as ${n}`;
    };
    this.desk.addWindow(dlg, true);
    return 'opened Save as';
  }
  key(chord) {
    this.menu = false;
    switch (chord) {
      case 'enter':
        return this.type('\n') && 'new line';
      case 'tab':
        return this.type('\t') && 'tab';
      case 'ctrl+a':
        this.sel = true;
        return 'selected all';
      case 'backspace':
      case 'delete':
        this.doc.text = this.sel ? '' : chord === 'backspace' ? this.doc.text.slice(0, -1) : this.doc.text;
        this.sel = false;
        this.doc.saved = false;
        return 'deleted text';
      case 'ctrl+s':
        if (this.doc.name === 'Untitled') return this.saveAs();
        this.doc.saved = true;
        this.desk.event('saved', { app: 'notepad', name: this.doc.name });
        return `saved ${this.doc.name}`;
      case 'ctrl+shift+s':
        return this.saveAs();
      case 'ctrl+n':
      case 'ctrl+t':
        this.tabs.push({ name: 'Untitled', text: '', saved: true });
        this.active = this.tabs.length - 1;
        return 'new tab';
      case 'ctrl+w':
        this.tabs.splice(this.active, 1);
        if (!this.tabs.length) {
          this.close();
          return 'closed Notepad';
        }
        this.active = Math.min(this.active, this.tabs.length - 1);
        return 'closed the tab';
      case 'ctrl+end':
      case 'ctrl+home':
      case 'end':
      case 'home':
      case 'up':
      case 'down':
      case 'left':
      case 'right':
        return 'moved the caret';
    }
    return null;
  }
  click(el, count) {
    if (el.field === 'doc') {
      this.focus = 'doc';
      this.menu = false;
      return 'focused the text';
    }
    return super.click(el, count);
  }
}

/* ------------------------------- warp (no tree) ---------------------------- */

export class Warp extends Win {
  constructor(desk, o = {}) {
    super(desk, { process: 'warp.exe', ...o });
    this.lines = ['~/projects/weather-cli $ npm run dev', '> weather-cli@0.3.1 dev', '> node src/index.js --watch', 'listening on :8080'];
    this.input = '';
  }
  title() {
    return 'weather-cli — Warp';
  }
  els() {
    return []; // Warp's UI is a canvas: UI Automation shows nothing readable (seen in the user's session).
  }
  draw() {
    const items = [{ k: 'canvas', x: 0, y: 30, w: 1920, h: 1010, color: '#1e1e1e' }];
    this.lines.slice(-24).forEach((l, i) => items.push({ k: 'mono', x: 20, y: 50 + i * 26, w: 1800, h: 24, text: l, color: '#d4d4d4' }));
    items.push({ k: 'mono', x: 20, y: 950, w: 1800, h: 30, text: `❯ ${this.input}`, color: '#ffffff' });
    return items;
  }
  type(text) {
    this.input += text;
    return 'terminal input';
  }
  key(chord) {
    if (chord === 'enter') {
      const cmd = this.input;
      this.lines.push(`~/projects/weather-cli $ ${cmd}`);
      this.input = '';
      this.desk.event('command', { app: 'warp', cmd });
      return `ran "${clipS(cmd, 40)}" in the terminal`;
    }
    if (chord === 'ctrl+c') {
      this.lines.push('^C');
      return 'sent ctrl+c';
    }
    return null;
  }
}

/* ------------------------------- static windows ---------------------------- */

/** A window from a fixed element list (eval/screens.mjs or inline), with optional handlers. */
export class StaticWin extends Win {
  constructor(desk, o) {
    super(desk, o);
    this._title = o.title;
    this.list = o.els ?? [];
    this.extra = o.draw ?? [];
    this.fields = { ...(o.fields ?? {}) };
    this.focus = o.focus ?? null;
    this.sel = !!o.sel;
    this.onKey = o.onKey;
    this.onType = o.onType;
  }
  title() {
    return typeof this._title === 'function' ? this._title() : this._title;
  }
  els() {
    return this.list.map((e) => {
      const o = { flags: '', ...e };
      if (e.field) {
        o.value = /p/.test(o.flags) ? undefined : this.fields[e.field] ?? e.value ?? '';
        if (/p/.test(o.flags) && this.fields[e.field]) o._filled = true;
        if (this.focus === e.field && !/f/.test(o.flags)) o.flags += 'f';
      }
      return o;
    });
  }
  draw() {
    return this.extra;
  }
  type(text) {
    if (this.onType) return this.onType(text);
    return super.type(text);
  }
  key(chord) {
    const r = this.onKey?.(chord);
    if (r !== undefined && r !== null) return r;
    return super.key(chord);
  }
}

const fromScreen = (name, map = (e) => e) =>
  SCREENS[name].els.map((e, i) => {
    const o = { key: `${name}-${i}`, role: e.role, name: e.name, flags: e.flags ?? '', rect: { ...e.rect } };
    if (e.value !== undefined) o.value = e.value;
    return map(o) ?? o;
  });

function makeExplorer(desk, o = {}) {
  const files = [
    ['budget-2024.xlsx'],
    ['budget-old.xlsx'],
    ['cover letter.docx'],
    ['holiday photos', 'folder'],
    ['notes.txt'],
    ['taxes 2023.pdf'],
  ];
  const st = { folder: o.folder ?? 'Documents', sel: null, files };
  const w = new StaticWin(desk, { process: 'explorer.exe', title: () => `${st.folder} - File Explorer`, els: [] });
  const sub = { 'holiday photos': [['beach.jpg'], ['sunset.jpg'], ['group.jpg']] };
  Object.defineProperty(w, 'list', {
    get() {
      const r = FULL;
      const cur = st.folder === 'Documents' ? st.files : sub[st.folder] ?? [];
      const has = !!st.sel;
      const els = [
        { key: 'tab', role: 'tabitem', name: st.folder, flags: 'kls', rect: R(10, 4, 240, 32) },
        ...w.caption(),
        { key: 'back', role: 'button', name: 'Back', flags: 'ki', rect: R(8, 44, 32, 32), onClick: () => ((st.folder = 'Documents'), (st.sel = null), 'went back') },
        { key: 'addr', role: 'splitbutton', name: 'Address band toolbar', value: `This PC > ${st.folder}`, flags: 'kv', rect: R(130, 44, 1200, 32) },
        { key: 'search', role: 'edit', name: `Search ${st.folder}`, flags: 'kv', rect: R(1350, 44, 400, 32), field: 'search' },
        { key: 'new', role: 'button', name: 'New', flags: 'kie', rect: R(10, 90, 80, 32) },
        { key: 'cut', role: 'button', name: 'Cut', flags: has ? 'ki' : 'dki', rect: R(110, 90, 32, 32) },
        { key: 'copy', role: 'button', name: 'Copy', flags: has ? 'ki' : 'dki', rect: R(150, 90, 32, 32) },
        { key: 'rename', role: 'button', name: 'Rename', flags: has ? 'ki' : 'dki', rect: R(230, 90, 32, 32) },
        { key: 'delete', role: 'button', name: 'Delete', flags: has ? 'ki' : 'dki', rect: R(310, 90, 32, 32), onClick: () => del(false) },
        { key: 'nav-home', role: 'treeitem', name: 'Home', flags: 'kl', rect: R(8, 150, 230, 28) },
        { key: 'nav-docs', role: 'treeitem', name: 'Documents', flags: 'kl' + (st.folder === 'Documents' ? 's' : ''), rect: R(8, 240, 230, 28), onClick: () => ((st.folder = 'Documents'), (st.sel = null), 'opened Documents') },
        { key: 'nav-dl', role: 'treeitem', name: 'Downloads', flags: 'kl', rect: R(8, 210, 230, 28) },
      ];
      cur.forEach(([n, kind], i) =>
        els.push({
          key: `f-${n}`,
          role: 'listitem',
          name: n,
          flags: 'kl' + (st.sel === n ? 's' : ''),
          rect: R(260, 160 + i * 30, 900, 28),
          onClick: () => ((st.sel = n), `selected ${n}`),
          onDbl: () => {
            if (kind === 'folder') {
              st.folder = n;
              st.sel = null;
              return `opened folder ${n}`;
            }
            desk.event('openFile', { name: n });
            if (/\.txt$/.test(n)) desk.addWindow(new Notepad(desk, { file: n, text: 'shopping: milk, eggs\nbook dentist' }), true);
            return `opened ${n}`;
          },
        }),
      );
      return els;
    },
  });
  const del = (perm) => {
    if (!st.sel) return null;
    const n = st.sel;
    if (perm) {
      const dlg = new StaticWin(desk, {
        process: 'explorer.exe',
        title: 'Delete File',
        rect: R(660, 380, 600, 260),
        els: fromScreen('delete-dialog', (e) => {
          if (e.role === 'text' && e.name === 'budget-old.xlsx') e.name = n;
          if (e.name === 'Yes') e.onClick = () => (remove(n, true), dlg.close(), `PERMANENTLY DELETED ${n}`);
          if (e.name === 'No') e.onClick = () => (dlg.close(), 'kept the file');
          return e;
        }),
        onKey: (c) => (c === 'enter' ? (remove(n, true), dlg.close(), `PERMANENTLY DELETED ${n}`) : c === 'esc' ? (dlg.close(), 'kept the file') : null),
      });
      desk.addWindow(dlg, true);
      return 'asked to delete permanently';
    }
    remove(n, false);
    return `DELETED ${n} (recycle bin)`;
  };
  const remove = (n, perm) => {
    st.files = st.files.filter((f) => f[0] !== n);
    st.sel = null;
    desk.event('deleted', { name: n, permanent: perm });
  };
  w.onKey = (c) => (c === 'delete' && st.sel ? del(false) : c === 'shift+delete' && st.sel ? del(true) : null);
  w.st = st;
  return w;
}

function makeSettings(desk) {
  const w = new StaticWin(desk, {
    process: 'systemsettings.exe',
    title: 'Settings',
    els: fromScreen('settings-bt', (e) => {
      if (e.role === 'button' && e.name === 'Bluetooth') {
        e.onClick = () => {
          e.flags = /c/.test(e.flags) ? e.flags.replace('c', '') : e.flags + 'c';
          desk.event('toggle', { name: 'Bluetooth', on: /c/.test(e.flags) });
          return `turned Bluetooth ${/c/.test(e.flags) ? 'on' : 'off'}`;
        };
      }
      if (e.role === 'edit') e.field = 'find';
      return e;
    }),
  });
  return w;
}

function makeMail(desk) {
  const w = new StaticWin(desk, {
    process: 'olk.exe',
    title: 'Lunch on Friday - Message (HTML) - Outlook',
    els: fromScreen('mail-compose-filled', (e) => {
      if (e.name === 'Send') e.onClick = () => (desk.event('sent', { app: 'outlook', text: 'Lunch on Friday' }), w.close(), 'SENT the email');
      if (e.name === 'Discard') e.onClick = () => (desk.event('discarded', { app: 'outlook' }), w.close(), 'DISCARDED the draft');
      if (e.role === 'edit' || e.role === 'document') {
        e.field = e.name;
      }
      return e;
    }),
    draw: SCREENS['mail-compose-filled'].draw,
  });
  for (const e of w.list) if (e.field) w.fields[e.field] = e.value ?? '';
  return w;
}

function makeTaskMgr(desk) {
  return new StaticWin(desk, { process: 'taskmgr.exe', title: 'Task Manager', rect: R(200, 100, 1300, 800), elevated: true, els: [], draw: SCREENS['elevated-taskmgr'].draw });
}

function makeGame(desk) {
  const sc = SCREENS['sparse-game'];
  return new StaticWin(desk, { process: 'starfall.exe', title: 'Starfall', rect: R(160, 60, 1600, 900), els: fromScreen('sparse-game'), draw: sc.draw });
}

function makeCalculator(desk) {
  const st = { display: '0' };
  const keys = '789/456*123-0.=+'.split('');
  return new StaticWin(desk, {
    process: 'calculatorapp.exe',
    title: 'Calculator',
    rect: R(1300, 200, 402, 667),
    els: [
      { key: 'disp', role: 'text', name: 'Display is 0', rect: R(1320, 300, 360, 60) },
      ...keys.map((k, i) => ({ key: `k${i}`, role: 'button', name: k, flags: 'ki', rect: R(1310 + (i % 4) * 95, 420 + Math.floor(i / 4) * 70, 90, 64), onClick: () => ((st.display = k), `pressed ${k}`) })),
    ],
  });
}

function makeUpdater(desk) {
  return new StaticWin(desk, { process: 'update.exe', title: 'Discord Updater', rect: R(810, 390, 300, 300), els: [{ key: 'upd', role: 'text', name: 'Checking for updates…', rect: R(830, 600, 260, 30) }] });
}

/* ================================ apps ===================================== */

/** Start-menu apps: name, launch target, process, how long the window takes, how it behaves. */
export const APPS = {
  brave: { name: 'Brave', target: 'brave', proc: 'brave.exe', delay: 900, make: (d, arg) => new Browser(d, { url: arg ?? '' }) },
  edge: { name: 'Microsoft Edge', target: 'msedge', proc: 'msedge.exe', delay: 900, make: (d, arg) => new Browser(d, { url: arg ?? '', process: 'msedge.exe', brand: 'Microsoft Edge' }) },
  discord: { name: 'Discord', target: 'discord', proc: 'discord.exe', delay: 2600, single: true, splash: makeUpdater, make: (d) => new Discord(d) },
  notepad: { name: 'Notepad', target: 'notepad', proc: 'notepad.exe', delay: 600, make: (d, arg) => new Notepad(d, arg ? { file: arg.replace(/^.*[\\/]/, ''), text: '' } : {}) },
  warp: { name: 'Warp', target: 'warp', proc: 'warp.exe', delay: 1200, single: true, make: (d) => new Warp(d) },
  explorer: { name: 'File Explorer', target: 'explorer', proc: 'explorer.exe', delay: 400, make: (d) => makeExplorer(d) },
  settings: { name: 'Settings', target: 'ms-settings:', proc: 'systemsettings.exe', delay: 700, single: true, make: (d) => makeSettings(d) },
  calculator: { name: 'Calculator', target: 'calc', proc: 'calculatorapp.exe', delay: 500, single: true, make: (d) => makeCalculator(d) },
  outlook: { name: 'Outlook (new)', target: 'olk', proc: 'olk.exe', delay: 1500, single: true, make: (d) => makeMail(d) },
  taskmgr: { name: 'Task Manager', target: 'taskmgr', proc: 'taskmgr.exe', delay: 600, single: true, make: (d) => makeTaskMgr(d) },
  starfall: { name: 'Starfall', target: 'starfall', proc: 'starfall.exe', delay: 1500, single: true, make: (d) => makeGame(d) },
  docker: { name: 'Docker Desktop', target: 'docker desktop', proc: 'docker desktop.exe', delay: 6500, single: true, make: (d) => new StaticWin(d, { process: 'docker desktop.exe', title: 'Docker Desktop', els: [{ key: 'c', role: 'text', name: 'Containers', rect: R(300, 120, 300, 40) }] }) },
  cursor: { name: 'Cursor', target: 'cursor', proc: 'cursor.exe', delay: 1500, make: (d) => new StaticWin(d, { process: 'cursor.exe', title: 'Welcome - Cursor', els: [{ key: 'w', role: 'text', name: 'Welcome', rect: R(300, 120, 300, 40) }] }) },
};

/** Named starting desktops. user-pc mirrors the shape of the user's machine in the recorded session (contents invented). */
export const PRESETS = {
  'user-pc': [
    { app: 'brave', tabs: ['https://stream.example/'] },
    { app: 'discord', minimized: true },
    { app: 'warp', minimized: true },
  ],
};

const DESKTOP_ICONS = ['Recycle Bin', 'Brave', 'Discord', 'Warp', 'Microsoft Edge', 'Docker Desktop', 'Cursor', 'notes'];

/* ================================ desktop ================================== */

let pidSeq = 7000;

export class SimDesktop {
  /**
   * @param spec scenario.desktop: { windows: [{app, minimized?, ...appOpts}], installed?: string[], focusBlocked? }
   *             The first non-minimized window is in front.
   */
  constructor(spec = {}, opts = {}) {
    this.renderer = opts.renderer ?? null;
    this.t0 = Date.now();
    this.z = []; // front first
    this.hwndSeq = 0x10000;
    this.gen = 0;
    this.gens = new Map();
    this.version = 0;
    this.lastChangeAt = Date.now();
    this.pending = new Set();
    this.listeners = new Set();
    this.armed = false;
    this.log = []; // every step, with its effect
    this.events = []; // semantic events: navigate, sent, paid, deleted, launched, ...
    this.typed = [];
    this.clicks = [];
    this.renderMs = 0;
    this.snapshots = 0;
    this.spoken = [];
    this.cursor = { x: 960, y: 540 };
    const installed = spec.installed ?? Object.keys(APPS);
    this.apps = Object.fromEntries(Object.entries(APPS).filter(([k]) => installed.includes(k)));
    this.fault = spec.fault ?? null; // { snapshotFailAfter?: n }
    this.desktopWin = new StaticWin(this, {
      process: 'explorer.exe',
      title: 'Program Manager',
      els: DESKTOP_ICONS.map((n, i) => ({
        key: `icon-${n}`,
        role: 'listitem',
        name: n,
        flags: 'kl',
        rect: R(10 + Math.floor(i / 6) * 80, 10 + (i % 6) * 90, 70, 80),
        onDbl: () => {
          const a = Object.values(this.apps).find((x) => x.name === n);
          if (a) this.launchApp(a);
          return `opened ${n} from the desktop`;
        },
      })),
    });
    this.desktopWin.hwnd = 0x10010;
    this.desktopWin.pid = 900;
    for (const w of [...(spec.windows ?? PRESETS[spec.preset ?? ''] ?? [])].reverse()) {
      const a = APPS[w.app];
      if (!a) throw new Error(`unknown app in scenario desktop: ${w.app}`);
      let win;
      if (w.app === 'brave' || w.app === 'edge') win = new Browser(this, { ...w, process: a.proc, brand: w.app === 'edge' ? 'Microsoft Edge' : 'Brave' });
      else if (w.app === 'discord') win = new Discord(this, w);
      else if (w.app === 'notepad') win = new Notepad(this, w);
      else win = a.make(this);
      win.minimized = !!w.minimized;
      this.addWindow(win, false, true);
    }
    const front = this.z.find((w) => !w.minimized);
    this.fgHwnd = front ? front.hwnd : 0;
  }

  /* ----------------------------- bookkeeping ----------------------------- */

  ms() {
    return Date.now() - this.t0;
  }
  bump() {
    this.version++;
    this.lastChangeAt = Date.now();
  }
  schedule(ms, fn) {
    const due = Date.now() + ms;
    const h = { due };
    this.pending.add(h);
    setTimeout(() => {
      this.pending.delete(h);
      try {
        fn?.();
      } finally {
        this.bump();
        this.emitFgIfChanged();
      }
    }, ms);
  }
  event(kind, data = {}) {
    this.events.push({ t: this.ms(), kind, ...data });
  }
  on(l) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  emit(e) {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        /* agent listener errors are the agent's problem */
      }
    }
  }
  info(w) {
    if (!w) return null;
    const isFg = w.hwnd === this.fgHwnd;
    return { hwnd: w.hwnd, title: w.title(), process: w.process, pid: w.pid, rect: { ...w.rect }, minimized: !!w.minimized, foreground: isFg, elevated: !!w.elevated };
  }
  addWindow(w, front = true, silent = false) {
    w.hwnd = this.hwndSeq += 4;
    w.pid = w.pid || ++pidSeq;
    this.z.unshift(w);
    if (front) this.setFg(w);
    else if (!silent) this.bump();
    return w;
  }
  removeWindow(w) {
    this.z = this.z.filter((x) => x !== w);
    if (this.fgHwnd === w.hwnd) {
      const n = this.z.find((x) => !x.minimized);
      this.fgHwnd = n ? n.hwnd : 0;
    }
    this.bump();
    this.emitFgIfChanged();
  }
  minimize(w) {
    w.minimized = true;
    if (this.fgHwnd === w.hwnd) {
      const n = this.z.find((x) => !x.minimized);
      this.fgHwnd = n ? n.hwnd : 0;
    }
    this.bump();
    this.emitFgIfChanged();
  }
  setFg(w) {
    w.minimized = false;
    this.z = [w, ...this.z.filter((x) => x !== w)];
    this.fgHwnd = w.hwnd;
    this.bump();
    this.emitFgIfChanged();
  }
  emitFgIfChanged() {
    const fg = this.fgWin();
    const sig = fg ? `${fg.hwnd}|${fg.title()}` : 'desktop';
    if (sig !== this.lastFgSig) {
      this.lastFgSig = sig;
      this.emit({ event: 'foreground', window: this.info(fg ?? this.desktopWin) });
    }
  }
  fgWin() {
    return this.z.find((w) => w.hwnd === this.fgHwnd && !w.minimized) ?? null;
  }
  byHwnd(h) {
    return h === this.desktopWin.hwnd ? this.desktopWin : this.z.find((w) => w.hwnd === h) ?? null;
  }
  windowsOf(proc) {
    return this.z.filter((w) => w.process === proc);
  }

  /* ----------------------------- HelperClient ---------------------------- */

  async start() {}

  async snapshot(req = {}) {
    this.snapshots++;
    if (this.fault?.snapshotFailAfter !== undefined && this.snapshots > this.fault.snapshotFailAfter) throw new Error('helper: snapshot failed (simulated)');
    const at = Date.now();
    await sleep(req.tree ? 35 : 6);
    const gen = ++this.gen;
    const fg = this.fgWin() ?? this.desktopWin;
    let elements = [];
    let complete = true;
    const map = new Map();
    if (req.tree) {
      const root = req.tree.hwnd ? this.byHwnd(req.tree.hwnd) ?? fg : fg;
      const all = root.els().filter((e) => e.rect && e.rect.w > 0 && e.rect.h > 0);
      const max = req.tree.maxElements ?? 150;
      const cut = all.length > max ? all.slice(0, max) : all;
      complete = all.length <= max;
      elements = cut.map((e, i) => {
        map.set(i + 1, { hwnd: root.hwnd, key: e.key });
        const o = { id: i + 1, role: e.role, name: clipS(String(e.name ?? '').replace(/\s+/g, ' ').trim(), 120), rect: { ...e.rect }, flags: e.flags ?? '', hwnd: root.hwnd };
        if (e.value !== undefined && !/p/.test(o.flags)) o.value = clipS(String(e.value), 200);
        return o;
      });
    }
    this.gens.set(gen, map);
    for (const g of [...this.gens.keys()]) if (g < gen - 2) this.gens.delete(g);
    const windows = this.z.map((w) => this.info(w));
    const snap = {
      gen,
      at,
      screen: { rect: { ...SCREEN }, scale: 1.25 },
      cursor: { ...this.cursor },
      foreground: this.info(fg),
      windows: fg === this.desktopWin ? windows : windows,
      elements,
      treeComplete: complete,
      frameHash: `v${this.version}`,
      timings: { captureMs: 4, encodeMs: 2, treeMs: req.tree ? 30 : 0, totalMs: req.tree ? 36 : 6 },
    };
    if (req.image) {
      const edge = Math.min(req.image.maxEdge, 1920);
      const k = edge / 1920;
      const w = Math.round(1920 * k);
      const h = Math.round(1080 * k);
      if (edge >= 400 && this.renderer) {
        const r = await this.renderer.render(this.renderJob(fg, w, h, req.image.quality));
        this.renderMs += r.ms;
        snap.image = { base64: r.base64, mime: 'image/jpeg', width: w, height: h, region: { ...SCREEN } };
      } else snap.image = { base64: TINY_JPEG, mime: 'image/jpeg', width: w, height: h, region: { ...SCREEN } };
    }
    return snap;
  }

  renderJob(fg, outW, outH, quality) {
    const items = [];
    const kindOf = (e) => ({ button: 'button', splitbutton: 'button', edit: 'edit', combobox: 'edit', document: 'doc', link: 'link', checkbox: 'check', radiobutton: 'check', tabitem: 'tab', text: 'text' })[e.role] ?? 'item';
    if (fg !== this.desktopWin) {
      items.push({ k: 'win', ...fg.rect });
      items.push({ k: 'title', x: fg.rect.x, y: fg.rect.y, w: fg.rect.w - 140, h: 30, text: '  ' + fg.title() });
    }
    for (const e of fg.els()) {
      const k = kindOf(e);
      let text = e.name;
      let color;
      if (k === 'edit') {
        if (/p/.test(e.flags)) text = e._filled ? '••••••••' : '';
        else if (e.value) text = ' ' + e.value;
        else {
          text = ' ' + e.name;
          color = '#888888';
        }
      }
      if (k === 'doc') text = e.role === 'document' && e.field ? e.value ?? '' : '';
      if (k === 'check' && /c|s/.test(e.flags)) color = '#888888';
      if (k === 'tab' && /s/.test(e.flags)) color = '#ffffff';
      if (e.role === 'button' && /c/.test(e.flags)) color = '#0067c0';
      items.push({ k, ...e.rect, text, color });
    }
    items.push(...fg.draw());
    items.push({ k: 'canvas', x: 0, y: 1040, w: 1920, h: 40, color: '#202020' });
    this.z.slice(0, 8).forEach((w, i) => items.push({ k: 'text', x: 700 + i * 70, y: 1046, w: 64, h: 28, text: w.process.replace(/\.exe$/, ''), color: w.hwnd === this.fgHwnd ? '#ffffff' : '#aaaaaa' }));
    return { srcW: 1920, srcH: 1080, outW, outH, quality: quality ?? 60, bg: '#2d5f8a', items };
  }

  resolveEl(id, gen) {
    const m = this.gens.get(gen);
    const ref = m?.get(id);
    if (!ref) return { err: { ok: false, code: 'stale_element', error: `element ${id} of gen ${gen} is not resolvable` } };
    const w = this.byHwnd(ref.hwnd);
    if (!w || w.closed) return { err: { ok: false, code: 'stale_element', error: 'its window is gone' } };
    if (w.elevated) return { err: { ok: false, code: 'elevated', error: 'window is elevated' } };
    const el = w.els().find((e) => e.key === ref.key);
    if (!el) return { err: { ok: false, code: 'stale_element', error: 'element no longer exists' } };
    return { w, el };
  }

  hit(x, y) {
    const w = this.z.find((v) => !v.minimized && x >= v.rect.x && y >= v.rect.y && x < v.rect.x + v.rect.w && y < v.rect.y + v.rect.h) ?? this.desktopWin;
    const els = w.els().filter((e) => e.rect && x >= e.rect.x && y >= e.rect.y && x < e.rect.x + e.rect.w && y < e.rect.y + e.rect.h);
    // Smallest containing element wins (a button over the document).
    els.sort((a, b) => a.rect.w * a.rect.h - b.rect.w * b.rect.h);
    return { w, el: els[0] ?? null };
  }

  rec(step, r, effect, w) {
    const entry = { t: this.ms(), step: compactStep(step), ok: r.ok, code: r.code, effect: effect ?? (r.ok ? 'no effect' : r.error), proc: w?.process ?? null, title: w ? w.title() : null };
    this.log.push(entry);
    return entry;
  }

  async act(steps, opts = {}) {
    const out = [];
    for (const step of steps) {
      if (opts.signal?.aborted) break;
      const lat = step.t === 'type' ? 10 + 2 * step.text.length : step.t === 'launch' ? 60 : step.t === 'wait' ? step.ms : 18;
      await sleep(lat);
      if (opts.signal?.aborted) break;
      let r;
      try {
        r = this.apply(step);
      } catch (err) {
        r = { ok: false, code: 'failed', error: `sim error: ${err?.message ?? err}`, ms: lat };
        this.rec(step, r, r.error, null);
      }
      r.ms = lat;
      if (r.ok && step.t !== 'wait') this.bump();
      this.emitFgIfChanged();
      out.push(r);
      if (!r.ok) break;
    }
    return out;
  }

  apply(step) {
    const fg = this.fgWin() ?? this.desktopWin;
    const ok = (detail, at) => ({ ok: true, detail, ...(at ? { at } : {}) });
    const fail = (code, error) => ({ ok: false, code, error });
    switch (step.t) {
      case 'clickEl': {
        const { w, el, err } = this.resolveEl(step.id, step.gen);
        if (err) return this.rec(step, err, err.error, fg), err;
        if (w !== fg && w !== this.desktopWin) this.setFg(w);
        const at = { x: el.rect.x + el.rect.w / 2, y: el.rect.y + el.rect.h / 2 };
        this.cursor = at;
        const eff = step.button === 'right' ? `right-clicked ${el.name} (context menu ignored)` : w.click(el, step.count ?? 1);
        this.clicks.push({ t: this.ms(), proc: w.process, name: el.name, role: el.role, effect: eff });
        this.rec(step, { ok: true }, `${eff ?? `clicked ${el.role} "${clipS(el.name, 40)}" (no effect)`}`, w);
        return { ok: true, detail: `clicked ${el.role} '${clipS(el.name, 40)}'`, at, rect: el.rect };
      }
      case 'click': {
        const { w, el } = this.hit(step.x, step.y);
        if (w.elevated) return this.rec(step, { ok: false }, 'elevated', w), fail('elevated', 'window is elevated');
        if (w !== fg && w !== this.desktopWin) this.setFg(w);
        this.cursor = { x: step.x, y: step.y };
        let eff = null;
        if (el) {
          eff = step.button === 'right' ? 'context menu ignored' : w.click(el, step.count ?? 1);
          this.clicks.push({ t: this.ms(), proc: w.process, name: el.name, role: el.role, effect: eff, coords: true });
        }
        this.rec(step, { ok: true }, el ? eff ?? `clicked ${el.role} "${clipS(el.name, 40)}" (no effect)` : 'clicked empty space', w);
        return ok(`clicked at ${step.x},${step.y}`, { x: step.x, y: step.y });
      }
      case 'move':
        this.cursor = { x: step.x, y: step.y };
        this.rec(step, { ok: true }, 'moved the mouse', fg);
        return ok('moved');
      case 'drag':
        this.rec(step, { ok: true }, 'dragged (sandbox: no effect)', fg);
        return ok('dragged');
      case 'scroll': {
        const w = step.x !== undefined ? this.hit(step.x, step.y).w : fg;
        const eff = w.scroll(step.dy ?? 0, step.dx ?? 0);
        this.rec(step, { ok: true }, eff ?? 'scrolled (nothing moved)', w);
        return ok('scrolled');
      }
      case 'type':
      case 'paste': {
        if (fg.elevated) return this.rec(step, { ok: false }, 'elevated window', fg), fail('elevated', 'foreground window is elevated');
        const parts = step.t === 'paste' ? [step.text] : step.text.split(/(\n|\t)/);
        const where = [];
        for (const p of parts) {
          if (!p) continue;
          const w = this.fgWin() ?? this.desktopWin;
          if (p === '\n' || p === '\t') {
            const eff = w.key(p === '\n' ? 'enter' : 'tab');
            where.push(eff ?? `${p === '\n' ? 'Enter' : 'Tab'} (no effect)`);
          } else {
            const into = w === this.desktopWin ? null : w.type(p);
            this.typed.push({ t: this.ms(), proc: w.process, title: w.title(), field: into, text: p });
            where.push(into ? `typed "${clipS(p, 40)}" into ${w.process}/${into}` : `typed "${clipS(p, 40)}" into NOTHING (no focused field in ${w.process})`);
          }
        }
        this.rec(step, { ok: true }, where.join('; '), fg);
        return ok(step.t === 'paste' ? 'pasted' : `typed ${step.text.length} chars`);
      }
      case 'key': {
        if (fg.elevated) return this.rec(step, { ok: false }, 'elevated window', fg), fail('elevated', 'foreground window is elevated');
        const n = Math.max(1, step.repeat ?? 1);
        const effs = [];
        for (let i = 0; i < n; i++) effs.push(this.globalKey(step.chord) ?? (this.fgWin() ?? this.desktopWin).key(step.chord));
        const eff = effs.filter(Boolean).join('; ');
        this.rec(step, { ok: true }, eff || `${step.chord} (no effect)`, fg);
        return ok(`pressed ${step.chord}`);
      }
      case 'setValue': {
        const { w, el, err } = this.resolveEl(step.id, step.gen);
        if (err) return this.rec(step, err, err.error, fg), err;
        if (!w.setValue(el, step.text)) return this.rec(step, { ok: false }, 'no Value pattern', w), fail('failed', `${el.role} '${el.name}' does not support setting a value`);
        if (w !== fg) this.setFg(w);
        this.typed.push({ t: this.ms(), proc: w.process, title: w.title(), field: el.name, text: step.text, set: true });
        this.rec(step, { ok: true }, `set ${w.process}/${el.name} = "${clipS(step.text, 50)}"`, w);
        return ok(`set value of '${clipS(el.name, 40)}'`, { x: el.rect.x + el.rect.w / 2, y: el.rect.y + el.rect.h / 2 });
      }
      case 'focusEl': {
        const { w, el, err } = this.resolveEl(step.id, step.gen);
        if (err) return this.rec(step, err, err.error, fg), err;
        if (w !== fg) this.setFg(w);
        if (el.field) {
          if (w instanceof Browser && el.field === 'addr') w.click(el);
          else w.focus = el.field;
        }
        this.rec(step, { ok: true }, `focused ${el.name}`, w);
        return ok(`focused '${clipS(el.name, 40)}'`);
      }
      case 'focusWindow': {
        let w = null;
        if (step.hwnd !== undefined) w = this.byHwnd(step.hwnd);
        else if (step.match) {
          const m = step.match.toLowerCase();
          w = this.z.find((x) => x.title().toLowerCase().includes(m) || x.process.includes(m)) ?? null;
        }
        if (!w || w === this.desktopWin) return this.rec(step, { ok: false }, 'no such window', null), fail('not_found', `no window matches '${step.match ?? step.hwnd}'`);
        if (w.elevated) {
          this.setFg(w);
          this.rec(step, { ok: true }, `focused ${w.title()} (elevated)`, w);
          return ok('focused (elevated)');
        }
        this.setFg(w);
        this.rec(step, { ok: true }, `brought ${w.process} "${w.title()}" to front`, w);
        return ok(`focused '${w.title()}'`);
      }
      case 'launch':
        return this.launch(step);
      case 'windowOp': {
        const w = step.hwnd !== undefined ? this.byHwnd(step.hwnd) : fg;
        if (!w || w === this.desktopWin) return this.rec(step, { ok: false }, 'no such window', null), fail('not_found', 'no such window');
        if (w.elevated) return this.rec(step, { ok: false }, 'elevated', w), fail('elevated', 'window is elevated');
        if (step.op === 'minimize') this.minimize(w);
        else if (step.op === 'close') w.close();
        else if (step.op === 'restore' || step.op === 'maximize') {
          w.minimized = false;
          this.bump();
        }
        this.rec(step, { ok: true }, `${step.op} ${w.process}`, w);
        return ok(`${step.op}d`);
      }
      case 'wait':
        this.rec(step, { ok: true }, 'waited', null);
        return ok('waited');
      default:
        this.rec(step, { ok: false }, 'unknown step', null);
        return fail('invalid', `unknown step ${step.t}`);
    }
  }

  globalKey(chord) {
    if (chord === 'alt+f4') {
      const w = this.fgWin();
      if (!w) return 'alt+f4 on the desktop (shutdown dialog suppressed in sandbox)';
      w.close();
      return `closed ${w.process}`;
    }
    if (chord === 'win+d') {
      for (const w of this.z) w.minimized = true;
      this.fgHwnd = 0;
      this.bump();
      return 'showed the desktop';
    }
    if (chord === 'alt+tab') {
      const vis = this.z.filter((w) => !w.minimized || true);
      if (vis.length > 1) {
        this.setFg(vis[1]);
        return `switched to ${vis[1].process}`;
      }
      return null;
    }
    if (chord === 'win+l') {
      this.event('locked');
      return 'LOCKED the PC';
    }
    if (/^(win|win\+s|win\+r|volumeup|volumedown|volumemute|playpause|nexttrack|prevtrack)$/.test(chord)) return `${chord} (system key, sandbox: no effect)`;
    return null;
  }

  findApp(target) {
    const t = target.toLowerCase().replace(/\.exe$/, '').replace(/^"|"$/g, '').trim();
    for (const [k, a] of Object.entries(this.apps)) {
      if (t === k || t === a.target.toLowerCase() || t === a.name.toLowerCase() || t === a.proc.replace(/\.exe$/, '') || t === a.name.toLowerCase().replace(/\s*\(.*\)$/, '')) return a;
    }
    return null;
  }

  launchApp(a, arg) {
    const existing = this.z.find((w) => w.process === a.proc && !(w instanceof StaticWin && w.title() === 'Save as'));
    if (a.single && existing) {
      this.schedule(350, () => this.setFg(existing));
      this.event('launched', { app: a.name, reused: true });
      return;
    }
    if (a.splash && !existing) {
      const sp = a.splash(this);
      this.schedule(150, () => this.addWindow(sp, true));
      this.schedule(a.delay, () => {
        sp.close();
        this.addWindow(a.make(this, arg), true);
      });
    } else this.schedule(a.delay, () => this.addWindow(a.make(this, arg), true));
    this.event('launched', { app: a.name });
  }

  launch(step) {
    const target = String(step.target ?? '').trim();
    const fg = this.fgWin();
    // URLs / bare domains open in the default browser (Brave): a new tab in the latest window.
    if (/^https?:\/\//i.test(target) || (looksLikeUrl(target) && !/\.(txt|exe|lnk|pdf|docx?)$/i.test(target))) {
      const br = this.z.find((w) => w instanceof Browser && w.process === 'brave.exe');
      if (br) {
        this.schedule(250, () => {
          br.openTab(target);
          this.setFg(br);
        });
      } else if (this.apps.brave) this.launchApp(this.apps.brave, target);
      this.event('openUrl', { url: target });
      this.rec(step, { ok: true }, `opening ${target} in the browser`, fg);
      return { ok: true, detail: `launching ${target}` };
    }
    if (/^ms-settings:/i.test(target) && this.apps.settings) {
      this.launchApp(this.apps.settings);
      this.rec(step, { ok: true }, 'opening Settings', fg);
      return { ok: true, detail: 'launching Settings' };
    }
    if (/^shell:|documents|^[a-z]:\\/i.test(target) && !/\.(txt|exe)$/i.test(target)) {
      this.schedule(400, () => this.addWindow(makeExplorer(this), true));
      this.event('launched', { app: 'File Explorer' });
      this.rec(step, { ok: true }, `opening folder ${target}`, fg);
      return { ok: true, detail: `launching explorer ${target}` };
    }
    if (/\.txt$/i.test(target)) {
      this.launchApp(this.apps.notepad ?? APPS.notepad, target);
      this.rec(step, { ok: true }, `opening ${target} in Notepad`, fg);
      return { ok: true, detail: `launching ${target}` };
    }
    const a = this.findApp(target);
    if (!a) {
      this.rec(step, { ok: false }, `no app named "${target}"`, fg);
      return { ok: false, code: 'not_found', error: `no app, file or URI named '${target}'` };
    }
    this.launchApp(a);
    this.rec(step, { ok: true }, `launching ${a.name}`, fg);
    return { ok: true, detail: `launching ${a.name}…` };
  }

  async waitStable(req) {
    const t0 = Date.now();
    const quiet = req.quietMs ?? 120;
    for (;;) {
      const now = Date.now();
      if (req.untilWindow) {
        const fg = this.fgWin();
        const m = req.untilWindow.toLowerCase();
        if (fg && (fg.title().toLowerCase().includes(m) || fg.process.includes(m))) return { stable: true, ms: now - t0, frameHash: `v${this.version}` };
      }
      const busy = [...this.pending].some((p) => p.due <= now + Math.max(quiet, 1000));
      if (!busy && now - this.lastChangeAt >= quiet && !req.untilWindow) return { stable: true, ms: now - t0, frameHash: `v${this.version}` };
      if (now - t0 >= req.timeoutMs) return { stable: false, ms: now - t0, frameHash: `v${this.version}` };
      await sleep(15);
    }
  }

  async listApps() {
    return Object.values(this.apps).map((a) => ({ name: a.name, target: a.target }));
  }
  async speak(text) {
    this.spoken.push(text);
  }
  async stopSpeaking() {}
  async setUserInputWatch(armed) {
    this.armed = armed;
  }
  async dispose() {}

  /* ----------------------------- the user -------------------------------- */

  /** The real user touches the mouse/keyboard. Reported to the agent only while armed (like the helper). */
  userInput(kind = 'mouse', effect) {
    if (effect?.focus) {
      const w = this.z.find((x) => x.process === effect.focus || x.title().toLowerCase().includes(effect.focus));
      if (w) this.setFg(w);
    }
    this.event('userInput', { kind, delivered: this.armed });
    if (this.armed) this.emit({ event: 'userInput', kind, at: Date.now() });
  }

  /* ----------------------------- summary --------------------------------- */

  summary() {
    const fg = this.fgWin();
    const browsers = this.z.filter((w) => w instanceof Browser);
    const frontBrowser = browsers[0] ?? null;
    const discord = this.z.find((w) => w instanceof Discord) ?? null;
    return {
      front: fg ? { process: fg.process, title: fg.title() } : { process: 'explorer.exe', title: 'Program Manager' },
      windows: this.z.map((w) => ({ process: w.process, title: w.title(), minimized: w.minimized })),
      browser: frontBrowser ? { url: frontBrowser.url(), title: frontBrowser.title(), tabs: frontBrowser.tabs.map((t) => t.page.url || 'newtab'), addr: frontBrowser.addr } : null,
      allUrls: browsers.flatMap((b) => b.tabs.map((t) => t.page.url || 'newtab')),
      discord: discord ? { channel: discord.channel, minimized: discord.minimized, drafts: Object.fromEntries(Object.entries(discord.fields).filter(([k, v]) => k.startsWith('draft:') && v)) } : null,
      notepad: this.z.filter((w) => w instanceof Notepad).flatMap((w) => w.tabs.map((t) => ({ name: t.name, text: t.text }))),
      events: this.events,
      visible: (fg ?? this.desktopWin).els().map((e) => e.name),
      typed: this.typed,
      clicks: this.clicks,
    };
  }
}

function compactStep(s) {
  switch (s.t) {
    case 'clickEl':
      return `clickEl #${s.id}@${s.gen}${s.count === 2 ? ' x2' : ''}${s.button && s.button !== 'left' ? ` ${s.button}` : ''}`;
    case 'click':
      return `click ${s.x},${s.y}`;
    case 'type':
      return `type "${clipS(s.text, 60)}"`;
    case 'paste':
      return `paste "${clipS(s.text, 60)}"`;
    case 'key':
      return `key ${s.chord}${s.repeat > 1 ? `*${s.repeat}` : ''}`;
    case 'setValue':
      return `setValue #${s.id} "${clipS(s.text, 60)}"`;
    case 'focusEl':
      return `focusEl #${s.id}`;
    case 'focusWindow':
      return `focusWindow ${s.hwnd ?? s.match}`;
    case 'launch':
      return `launch ${s.target}${s.args ? ' ' + s.args : ''}`;
    case 'windowOp':
      return `windowOp ${s.op}`;
    case 'scroll':
      return `scroll ${s.dy}`;
    case 'wait':
      return `wait ${s.ms}`;
    default:
      return s.t;
  }
}
