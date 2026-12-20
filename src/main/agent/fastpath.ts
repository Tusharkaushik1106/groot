/**
 * Fast path: obvious commands handled locally with zero model calls.
 *
 * Pure functions. The matcher returns action-language lines (the same language the
 * model speaks, so execution, safety and history share one path) plus a reply.
 * It only matches when it is sure; anything conditional or referential returns null.
 */
import type { AppEntry, WindowInfo } from '../../shared/types';
import { normChord, quote } from './language';
import { damerau } from './correct';

export interface FastContext {
  apps: AppEntry[];
  /** Visible top-level windows (Groot's own excluded), front first. */
  windows: WindowInfo[];
  /** Process of the window the command would act on (Groot's own panel excluded), lower-case. '' when unknown. */
  fgProcess?: string;
  /** The request was spoken (dictated punctuation words become punctuation). */
  voice?: boolean;
}

export interface FastPlan {
  lines: string[];
  reply: string;
  /** Status line while it runs. */
  status: string;
  /** Internal: window title to wait for after an open, when chaining. */
  _title?: string;
}

/* ----------------------------- normalisation -------------------------------- */

const PREFIXES: RegExp[] = [
  /^(hey|hi|ok|okay|yo)[\s,]+groot\b[\s,!.:]*/i,
  /^groot\b[\s,!.:]*/i,
  /^(please|pls|plz|kindly)\b[\s,]*/i,
  /^(can|could|would|will) you\s+(please\s+)?/i,
  /^(i want|i'd like|i would like|i need) (you )?to\s+/i,
  /^(go ahead and|just|quickly|now|then)\s+/i,
  /^(and|also|and then|so)\s+/i,
  /^let'?s\s+/i,
];
const SUFFIXES: RegExp[] = [
  /[\s,]+(please|pls|for me|thanks|thank you|now|right now|real quick|quickly)$/i,
  /,\s*groot$/i,
];

/** Strips politeness and wake words; keeps the user's casing. Dictation ("type ...") keeps its tail verbatim. */
export function stripFillers(raw: string): string {
  let s = raw.replace(/\s+/g, ' ').trim();
  for (let pass = 0; pass < 4; pass++) {
    const before = s;
    for (const re of PREFIXES) s = s.replace(re, '').trim();
    if (/^(type|dictate|type out|type in|enter the text|input)\b/i.test(s)) return s; // "type hello from groot" keeps "groot"
    s = s.replace(/[?!.]+$/, '').trim();
    for (const re of SUFFIXES) s = s.replace(re, '').trim();
    if (s === before) break;
  }
  return s;
}

function low(s: string): string {
  return s.toLowerCase().replace(/[’]/g, "'").trim();
}

function normName(s: string): string {
  return s
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9+#]+/g, ' ')
    .trim();
}

function lev(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => i);
  for (let j = 1; j <= b.length; j++) {
    let prev = dp[0];
    dp[0] = j;
    for (let i = 1; i <= a.length; i++) {
      const tmp = dp[i];
      dp[i] = Math.min(dp[i] + 1, dp[i - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[a.length];
}

/* ----------------------------- tables --------------------------------------- */

const APP_ALIASES: Record<string, string> = {
  chrome: 'google chrome',
  'google chrome': 'google chrome',
  edge: 'microsoft edge',
  'microsoft edge': 'microsoft edge',
  firefox: 'firefox',
  'mozilla firefox': 'firefox',
  vscode: 'visual studio code',
  'vs code': 'visual studio code',
  'visual studio code': 'visual studio code',
  teams: 'microsoft teams',
  'microsoft teams': 'microsoft teams',
  store: 'microsoft store',
  'microsoft store': 'microsoft store',
  'windows terminal': 'terminal',
  calc: 'calculator',
  'command prompt': 'command prompt',
  cmd: 'command prompt',
  clock: 'clock',
  alarms: 'clock',
};

/** Launch targets that work without the Start-menu list. */
const BUILTIN_APPS: Record<string, { name: string; target: string; title: string }> = {
  notepad: { name: 'Notepad', target: 'notepad', title: 'Notepad' },
  calculator: { name: 'Calculator', target: 'calc', title: 'Calculator' },
  paint: { name: 'Paint', target: 'mspaint', title: 'Paint' },
  'file explorer': { name: 'File Explorer', target: 'explorer', title: 'File Explorer' },
  explorer: { name: 'File Explorer', target: 'explorer', title: 'File Explorer' },
  files: { name: 'File Explorer', target: 'explorer', title: 'File Explorer' },
  'command prompt': { name: 'Command Prompt', target: 'cmd', title: 'Command Prompt' },
  powershell: { name: 'PowerShell', target: 'powershell', title: 'PowerShell' },
  'task manager': { name: 'Task Manager', target: 'taskmgr', title: 'Task Manager' },
  'control panel': { name: 'Control Panel', target: 'control', title: 'Control Panel' },
  'snipping tool': { name: 'Snipping Tool', target: 'snippingtool', title: 'Snipping Tool' },
  wordpad: { name: 'WordPad', target: 'wordpad', title: 'WordPad' },
  terminal: { name: 'Terminal', target: 'wt', title: 'Terminal' },
};

const FOLDERS: Record<string, string> = {
  documents: 'shell:Personal',
  'my documents': 'shell:Personal',
  downloads: 'shell:Downloads',
  'my downloads': 'shell:Downloads',
  'downloads folder': 'shell:Downloads',
  desktop: 'shell:Desktop',
  'desktop folder': 'shell:Desktop',
  pictures: 'shell:My Pictures',
  'my pictures': 'shell:My Pictures',
  music: 'shell:My Music',
  'my music': 'shell:My Music',
  videos: 'shell:My Video',
  'my videos': 'shell:My Video',
  'recycle bin': 'shell:RecycleBinFolder',
  'this pc': 'shell:MyComputerFolder',
};

const SITES: Record<string, { url: string; title: string }> = {
  youtube: { url: 'https://www.youtube.com', title: 'YouTube' },
  google: { url: 'https://www.google.com', title: 'Google' },
  gmail: { url: 'https://mail.google.com', title: 'Gmail' },
  'google drive': { url: 'https://drive.google.com', title: 'Google Drive' },
  'google docs': { url: 'https://docs.google.com', title: 'Google Docs' },
  'google sheets': { url: 'https://sheets.google.com', title: 'Google Sheets' },
  'google maps': { url: 'https://maps.google.com', title: 'Google Maps' },
  'google calendar': { url: 'https://calendar.google.com', title: 'Google Calendar' },
  maps: { url: 'https://maps.google.com', title: 'Google Maps' },
  github: { url: 'https://github.com', title: 'GitHub' },
  facebook: { url: 'https://www.facebook.com', title: 'Facebook' },
  twitter: { url: 'https://x.com', title: 'X' },
  reddit: { url: 'https://www.reddit.com', title: 'Reddit' },
  wikipedia: { url: 'https://www.wikipedia.org', title: 'Wikipedia' },
  amazon: { url: 'https://www.amazon.com', title: 'Amazon' },
  netflix: { url: 'https://www.netflix.com', title: 'Netflix' },
  linkedin: { url: 'https://www.linkedin.com', title: 'LinkedIn' },
  instagram: { url: 'https://www.instagram.com', title: 'Instagram' },
  chatgpt: { url: 'https://chatgpt.com', title: 'ChatGPT' },
  'claude ai': { url: 'https://claude.ai', title: 'Claude' },
  'stack overflow': { url: 'https://stackoverflow.com', title: 'Stack Overflow' },
  'outlook web': { url: 'https://outlook.live.com', title: 'Outlook' },
  whatsapp: { url: 'https://web.whatsapp.com', title: 'WhatsApp' },
  'whatsapp web': { url: 'https://web.whatsapp.com', title: 'WhatsApp' },
  bing: { url: 'https://www.bing.com', title: 'Bing' },
  twitch: { url: 'https://www.twitch.tv', title: 'Twitch' },
};

const SETTINGS: Record<string, string> = {
  display: 'display', screen: 'display', resolution: 'display', brightness: 'display', 'night light': 'nightlight',
  sound: 'sound', audio: 'sound', volume: 'sound', bluetooth: 'bluetooth', devices: 'bluetooth',
  wifi: 'network-wifi', 'wi fi': 'network-wifi', network: 'network', internet: 'network', vpn: 'network-vpn', hotspot: 'network-mobilehotspot', 'mobile hotspot': 'network-mobilehotspot',
  notifications: 'notifications', 'focus assist': 'quiethours', focus: 'quiethours', 'do not disturb': 'quiethours',
  power: 'powersleep', battery: 'batterysaver', sleep: 'powersleep', storage: 'storagesense',
  apps: 'appsfeatures', 'installed apps': 'appsfeatures', 'default apps': 'defaultapps', startup: 'startupapps', 'startup apps': 'startupapps',
  personalization: 'personalization', personalisation: 'personalization', background: 'personalization-background', wallpaper: 'personalization-background',
  themes: 'themes', colors: 'colors', colours: 'colors', 'dark mode': 'colors', 'lock screen': 'lockscreen', taskbar: 'taskbar', 'start menu': 'personalization-start', fonts: 'fonts',
  mouse: 'mousetouchpad', touchpad: 'devices-touchpad', keyboard: 'typing', typing: 'typing', printers: 'printers', printer: 'printers',
  language: 'regionlanguage', region: 'regionlanguage', 'date and time': 'dateandtime', time: 'dateandtime', clock: 'dateandtime',
  update: 'windowsupdate', 'windows update': 'windowsupdate', updates: 'windowsupdate',
  privacy: 'privacy', camera: 'privacy-webcam', microphone: 'privacy-microphone', location: 'privacy-location',
  accounts: 'yourinfo', account: 'yourinfo', 'sign in options': 'signinoptions', 'sign in': 'signinoptions', about: 'about', system: 'system',
  multitasking: 'multitasking', clipboard: 'clipboard', 'remote desktop': 'remotedesktop', accessibility: 'easeofaccess', 'ease of access': 'easeofaccess',
  'game mode': 'gaming-gamemode', gaming: 'gaming-gamebar', 'windows security': 'windowsdefender', security: 'windowsdefender', backup: 'backup', recovery: 'recovery', 'proxy': 'network-proxy', ethernet: 'network-ethernet',
};

/** Named shortcuts: phrase (after filler stripping, lower-case) -> chord + reply. */
/**
 * Where a named shortcut may run locally, by foreground process. One table: the chord only
 * runs locally where it means the same thing everywhere in the group; elsewhere -> model.
 */
export type Where = 'any' | 'browser' | 'tabs' | 'nav' | 'docs' | 'browserOrDocs';
export const BROWSERS = ['chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'opera.exe', 'vivaldi.exe', 'arc.exe'];
const DOC_APPS = ['notepad.exe', 'winword.exe', 'excel.exe', 'powerpnt.exe', 'onenote.exe', 'code.exe', 'wordpad.exe', 'notepad++.exe', 'sublime_text.exe', 'mspaint.exe', 'acrobat.exe', 'acrord32.exe', 'devenv.exe', 'idea64.exe', 'pycharm64.exe'];
export const SHORTCUT_APPS: Record<Where, string[] | null> = {
  any: null,
  browser: BROWSERS,
  /** Tabbed apps where ctrl+t / ctrl+w / ctrl+tab manage tabs. */
  tabs: [...BROWSERS, 'explorer.exe', 'windowsterminal.exe', 'notepad.exe'],
  /** Back / forward / refresh / new window / address bar. */
  nav: [...BROWSERS, 'explorer.exe'],
  /** ctrl+s saves the document. */
  docs: DOC_APPS,
  /** find / print. */
  browserOrDocs: [...BROWSERS, ...DOC_APPS],
};

export function shortcutAllowed(where: Where, proc: string | undefined): boolean {
  const list = SHORTCUT_APPS[where];
  if (!list) return true;
  return !!proc && list.includes(proc.toLowerCase());
}

const SHORTCUTS: Array<{ re: RegExp; chord: string; where: Where; reply: string; repeat?: number }> = [
  { re: /^undo( (that|it|this|the last (thing|change|action)))?$/, chord: 'ctrl+z', where: 'any', reply: 'Undone.' },
  { re: /^redo( (that|it|this))?$/, chord: 'ctrl+y', where: 'any', reply: 'Redone.' },
  { re: /^copy( (that|it|this|the selection|selection|selected text))?$/, chord: 'ctrl+c', where: 'any', reply: 'Copied.' },
  { re: /^cut( (that|it|this|the selection|selection))?$/, chord: 'ctrl+x', where: 'any', reply: 'Cut.' },
  { re: /^paste( (that|it|this|here|the clipboard))?$/, chord: 'ctrl+v', where: 'any', reply: 'Pasted.' },
  { re: /^select (all|everything)( (the )?text)?$/, chord: 'ctrl+a', where: 'any', reply: 'Selected all.' },
  { re: /^save( (it|this|that|the (file|document|doc)|my work|changes|the changes))?$/, chord: 'ctrl+s', where: 'docs', reply: 'Saved.' },
  { re: /^(open )?(a )?new tab$/, chord: 'ctrl+t', where: 'tabs', reply: 'Opened a new tab.' },
  { re: /^close (this |the |current |that )?tab$/, chord: 'ctrl+w', where: 'tabs', reply: 'Closed the tab.' },
  { re: /^(reopen|restore|bring back) (the )?(last )?(closed )?tab$/, chord: 'ctrl+shift+t', where: 'browser', reply: 'Reopened the tab.' },
  { re: /^(next|switch) tab$|^go to (the )?next tab$/, chord: 'ctrl+tab', where: 'tabs', reply: 'Next tab.' },
  { re: /^(previous|prev|last) tab$|^go to (the )?previous tab$/, chord: 'ctrl+shift+tab', where: 'tabs', reply: 'Previous tab.' },
  { re: /^(go )?back( a page)?$|^previous page$/, chord: 'alt+left', where: 'nav', reply: 'Went back.' },
  { re: /^(go )?forward( a page)?$|^next page$/, chord: 'alt+right', where: 'nav', reply: 'Went forward.' },
  { re: /^(refresh|reload)( (the |this )?(page|tab|window))?$/, chord: 'f5', where: 'nav', reply: 'Refreshed.' },
  { re: /^zoom in( (a bit|more))?$/, chord: 'ctrl+=', where: 'browser', reply: 'Zoomed in.' },
  { re: /^zoom out( (a bit|more))?$/, chord: 'ctrl+-', where: 'browser', reply: 'Zoomed out.' },
  { re: /^(reset|actual|normal) zoom$|^reset (the )?zoom( level)?$|^zoom (to )?100( percent|%)?$/, chord: 'ctrl+0', where: 'browser', reply: 'Reset zoom.' },
  { re: /^(open )?find( on (this )?page)?$|^search (this|the) page$/, chord: 'ctrl+f', where: 'browserOrDocs', reply: 'Opened find.' },
  { re: /^print( (this|it|the page|the document))?$/, chord: 'ctrl+p', where: 'browserOrDocs', reply: 'Opened print.' },
  { re: /^(open )?(a )?new window$/, chord: 'ctrl+n', where: 'nav', reply: 'Opened a new window.' },
  { re: /^(go |toggle |enter |exit )?full ?screen( mode)?$/, chord: 'f11', where: 'browser', reply: 'Toggled full screen.' },
  { re: /^(go to|focus|select|click|open|jump to) (the )?(address|url|location) bar$|^(edit|change) (the )?(url|address)$/, chord: 'ctrl+l', where: 'nav', reply: 'Address bar selected.' },
  { re: /^(open )?task manager$/, chord: 'ctrl+shift+esc', where: 'any', reply: 'Opened Task Manager.' },
  { re: /^(show|go to) (the )?desktop$|^minimi[sz]e (all|everything)( windows)?$|^hide (all|everything)( windows)?$/, chord: 'win+d', where: 'any', reply: 'Showing the desktop.' },
  { re: /^(take|grab|capture) (a )?(screenshot|screen shot|snip|screen ?capture)$|^screenshot$|^snip( the screen)?$/, chord: 'win+shift+s', where: 'any', reply: 'Screenshot tool is open.' },
  { re: /^lock (the |my |this )?(pc|computer|screen|laptop|machine)$|^lock$/, chord: 'win+l', where: 'any', reply: 'Locked.' },
  { re: /^(switch (between )?windows|alt tab)$/, chord: 'alt+tab', where: 'any', reply: 'Switched windows.' },
  { re: /^(open )?(the )?start( menu)?$/, chord: 'win', where: 'any', reply: 'Opened Start.' },
  { re: /^(open )?(the )?emoji( panel| picker| keyboard)?$/, chord: 'win+.', where: 'any', reply: 'Opened emoji.' },
  { re: /^(open |show )?(the )?clipboard( history)?$/, chord: 'win+v', where: 'any', reply: 'Opened clipboard history.' },
  { re: /^(open |show )?(the )?(notifications|notification (center|centre|panel))$/, chord: 'win+n', where: 'any', reply: 'Opened notifications.' },
  { re: /^(open |show )?(the )?(quick settings|action (center|centre))$/, chord: 'win+a', where: 'any', reply: 'Opened quick settings.' },
  { re: /^(open )?(the )?(run dialog|run box)$/, chord: 'win+r', where: 'any', reply: 'Opened Run.' },
  { re: /^(volume up|turn (the )?volume up|turn (it|the sound) up|louder|increase (the )?volume|raise (the )?volume)$/, chord: 'volumeup', where: 'any', reply: 'Volume up.', repeat: 5 },
  { re: /^(volume up a (lot|bunch)|turn (the )?volume (way|all the way) up|much louder)$/, chord: 'volumeup', where: 'any', reply: 'Volume up.', repeat: 15 },
  { re: /^(volume up a (bit|little)|a (bit|little) louder|slightly louder)$/, chord: 'volumeup', where: 'any', reply: 'Volume up.', repeat: 2 },
  { re: /^(volume down|turn (the )?volume down|turn (it|the sound) down|quieter|softer|decrease (the )?volume|lower (the )?volume)$/, chord: 'volumedown', where: 'any', reply: 'Volume down.', repeat: 5 },
  { re: /^(volume down a (lot|bunch)|much quieter)$/, chord: 'volumedown', where: 'any', reply: 'Volume down.', repeat: 15 },
  { re: /^(volume down a (bit|little)|a (bit|little) quieter|slightly quieter)$/, chord: 'volumedown', where: 'any', reply: 'Volume down.', repeat: 2 },
  { re: /^(un)?mute( (the )?(sound|audio|volume|speakers|computer|pc))?$|^toggle mute$/, chord: 'volumemute', where: 'any', reply: 'Toggled mute.' },
  { re: /^(play|pause|resume|unpause|play pause|play\/pause)( (the )?(music|song|video|track|media|playback))?$/, chord: 'playpause', where: 'any', reply: 'Play/pause.' },
  { re: /^(next|skip)( (the |this )?(song|track))$|^(skip|next) (song|track)$|^skip$/, chord: 'nexttrack', where: 'any', reply: 'Next track.' },
  { re: /^(previous|prev|last)( (song|track))$|^go back a (song|track)$/, chord: 'prevtrack', where: 'any', reply: 'Previous track.' },
];

const RISKY_FAST = new Set(['win+l']);

/* ----------------------------- resolvers ------------------------------------ */

interface AppHit {
  name: string;
  target: string;
  title: string;
}

export function findApp(query: string, apps: AppEntry[]): AppHit | null {
  let q = normName(query);
  if (!q) return null;
  q = APP_ALIASES[q] ?? q;
  let best: { a: AppEntry; score: number } | null = null;
  let tie = false;
  for (const a of apps) {
    const n = normName(a.name);
    if (!n) continue;
    const bare = n.replace(/^(microsoft|google|mozilla|windows)\s+/, '');
    let score = 0;
    if (n === q) score = 100;
    else if (bare === q) score = 95;
    else if (n.startsWith(q + ' ') || bare.startsWith(q + ' ')) score = 80;
    else if (q.split(' ').every((w) => n.split(' ').includes(w))) score = 70;
    else if (q.length >= 5 && (lev(q, n) <= 1 || lev(q, bare) <= 1)) score = 60;
    if (!score) continue;
    // Prefer shorter names on equal score ("Word" over "WordPad"), and plain apps over uninstallers/helpers.
    if (/uninstall|readme|help|documentation|release notes|website|manual/.test(n)) score -= 40;
    if (score <= 0) continue;
    if (!best || score > best.score || (score === best.score && a.name.length < best.a.name.length)) {
      tie = !!best && score === best.score && a.name.length === best.a.name.length && a.name !== best.a.name;
      best = { a, score };
    } else if (score === best.score && a.name.length === best.a.name.length && a.name !== best.a.name) tie = true;
  }
  if (best && !tie) return { name: best.a.name, target: best.a.target, title: titleFor(best.a.name) };
  const b = BUILTIN_APPS[q];
  if (b) return { name: b.name, target: b.target, title: b.title };
  return null;
}

function titleFor(appName: string): string {
  // Window titles usually end with the app's short name ("Document1 - Word", "Inbox - Outlook").
  return appName.replace(/^(microsoft|google|mozilla)\s+/i, '').replace(/\s*\(.*\)\s*$/, '').trim();
}

const PROCESS_ALIASES: Record<string, string[]> = {
  chrome: ['chrome.exe'], 'google chrome': ['chrome.exe'], edge: ['msedge.exe'], 'microsoft edge': ['msedge.exe'], browser: ['chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'opera.exe'],
  firefox: ['firefox.exe'], word: ['winword.exe'], excel: ['excel.exe'], powerpoint: ['powerpnt.exe'], outlook: ['outlook.exe', 'olk.exe'],
  teams: ['ms-teams.exe', 'teams.exe'], 'vs code': ['code.exe'], vscode: ['code.exe'], code: ['code.exe'], explorer: ['explorer.exe'], 'file explorer': ['explorer.exe'],
  terminal: ['windowsterminal.exe'], notepad: ['notepad.exe'], spotify: ['spotify.exe'], slack: ['slack.exe'], discord: ['discord.exe'], zoom: ['zoom.exe'],
  calculator: ['calculatorapp.exe', 'calc.exe'], paint: ['mspaint.exe'],
  'microsoft teams': ['ms-teams.exe', 'teams.exe'], 'visual studio code': ['code.exe'], 'task manager': ['taskmgr.exe'], 'command prompt': ['cmd.exe', 'windowsterminal.exe'],
  powershell: ['powershell.exe', 'pwsh.exe', 'windowsterminal.exe'], 'snipping tool': ['snippingtool.exe'], wordpad: ['wordpad.exe'],
};

/** Process names a running instance of this app would have ("Discord" -> discord.exe, "Word" -> winword.exe). */
export function processesFor(...names: string[]): string[] {
  const out = new Set<string>();
  for (const n0 of names) {
    if (!n0) continue;
    const n = normName(n0);
    for (const p of PROCESS_ALIASES[n] ?? []) out.add(p);
    const bare = n.replace(/^(microsoft|google|mozilla)\s+/, '');
    for (const p of PROCESS_ALIASES[bare] ?? []) out.add(p);
    const exe = /([\w.-]+\.exe)$/i.exec(n0.trim());
    if (exe && !/^(update|setup|launcher|squirrel)\.exe$/i.test(exe[1])) out.add(exe[1].toLowerCase());
    if (!/[\\/:]/.test(n0)) out.add(n.replace(/\s+/g, '') + '.exe');
  }
  return [...out];
}

/** "open a new notepad window", "another chrome window": the user wants a fresh instance, not the running one. */
export function wantsNewInstance(texts: string[]): boolean {
  return texts.some((t) => /\b(another|second|fresh)\b|\bnew\s+(?:[\w.-]+\s+){0,3}(window|instance|copy)\b/i.test(t));
}

export function findWindow(query: string, windows: WindowInfo[]): WindowInfo | null {
  const q = normName(query);
  if (!q) return null;
  const procs = PROCESS_ALIASES[q];
  for (const w of windows) {
    if (!w.title.trim()) continue;
    if (procs && procs.includes(w.process)) return w;
  }
  for (const w of windows) {
    if (!w.title.trim()) continue;
    if (normName(w.title).includes(q)) return w;
  }
  for (const w of windows) {
    if (!w.title.trim()) continue;
    if (w.process.replace(/\.exe$/, '') === q.replace(/\s+/g, '')) return w;
  }
  return null;
}

/** Spoken keys -> chord: "control shift t", "alt f4", "the windows key", "page down". */
export function spokenChord(s: string): string | null {
  let t = low(s)
    .replace(/^the\s+/, '')
    .replace(/\s+(key|button|keys)$/, '')
    .replace(/\bpage down\b/g, 'pagedown')
    .replace(/\bpage up\b/g, 'pageup')
    .replace(/\bprint screen\b/g, 'printscreen')
    .replace(/\bcaps lock\b/g, 'capslock')
    .replace(/\bspace ?bar\b/g, 'space')
    .replace(/\b(up|down|left|right) arrow\b/g, '$1')
    .replace(/\barrow (up|down|left|right)\b/g, '$1')
    .replace(/\bwindows key\b/g, 'win')
    .replace(/\bwindows\b/g, 'win')
    .replace(/\bcontrol\b/g, 'ctrl')
    .replace(/\bescape\b/g, 'esc')
    .replace(/\breturn\b/g, 'enter')
    .replace(/\bf (\d{1,2})\b/g, 'f$1')
    .replace(/\s+(plus|and)\s+/g, '+')
    .replace(/\s*\+\s*/g, '+')
    .replace(/\s*-\s*(?=[a-z0-9])/g, '+')
    .trim();
  if (!t) return null;
  t = t.replace(/\s+/g, '+');
  return normChord(t);
}

const NUM_WORDS: Record<string, number> = { once: 1, one: 1, twice: 2, two: 2, three: 3, thrice: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

function settingsUri(topic: string): string | null {
  const t = normName(topic).replace(/^(the|my)\s+/, '').replace(/\s+(settings?|options|page|section)$/, '');
  if (!t || t === 'settings' || t === 'windows' || t === 'windows settings') return 'ms-settings:';
  const page = SETTINGS[t];
  return page ? `ms-settings:${page}` : null;
}

function cap(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

const REFERENTIAL = /\b(it|this|that|these|those|them|here|there|one|other|same|again|last|previous|next|first|second|third)\b/;

/* ----------------------------- single command ------------------------------- */

function matchOne(text: string, ctx: FastContext): FastPlan | null {
  const s = text.trim();
  const l = low(s);
  if (!l) return null;

  // type / dictate literal text
  let m = /^(?:type|dictate|type out|type in|enter the text|input)\s+(.+)$/is.exec(s);
  if (m) {
    let body = m[1].trim();
    let enter = false;
    const em = /(?:,?\s+(?:and|then)\s+(?:press|hit)\s+enter|,\s*enter|\s+and\s+send)$/i.exec(body);
    if (em) {
      if (/send$/i.test(em[0])) return null; // sending is the model's job (risk)
      enter = true;
      body = body.slice(0, em.index).trim();
    }
    const quoted = /^["“'](.*)["”']$/s.exec(body);
    if (quoted) body = quoted[1];
    else {
      // Unquoted: refuse a target field at the end ("hello into search": element fast path or model)
      // and composition requests, which need the model. Long dictation with "in"/"on" inside is text.
      if (/\s(?:in|into|inside)\s+(?:the\s+|my\s+|this\s+)?[\w-]+(?:\s+[\w-]+)?\s*(?:box|field|bar|tab|window|cell)?$/i.test(body) && body.split(/\s+/).length <= 8) return null;
      if (/^(?:a|an|some|the|my|me)\s+(?:\w+\s+){0,2}(?:poem|email|e-mail|message|letter|story|summary|note|paragraph|reply|response|haiku|joke|list|sentence|essay|description|bio|tweet|post|answer)\b/i.test(body)) return null;
      if (/^(?:something|anything|what|whatever)\b/i.test(body)) return null;
      if (ctx.voice) body = spokenPunctuation(body);
    }
    if (!body) return null;
    return { lines: [`type ${quote(body)}${enter ? ' enter' : ''}`], reply: 'Typed it.', status: 'Typing…' };
  }

  // scroll
  m = /^scroll(?: (?:the )?(?:page|window|it))? (up|down|left|right)(?: (a lot|lots|way (?:up|down)|all the way|a (?:little|bit)(?: bit)?|slightly|(?:a |one )?page|more|again|some|(\d{1,2}|once|twice|three|four|five) times?))?$/.exec(l);
  if (m) {
    const amt = m[2] ?? '';
    if (/page/.test(amt)) {
      const chord = m[1] === 'up' ? 'pageup' : m[1] === 'down' ? 'pagedown' : null;
      if (chord) return { lines: [`key ${chord}`], reply: `Scrolled ${m[1]}.`, status: `Scrolling ${m[1]}` };
    }
    if (/all the way|way /.test(amt) && (m[1] === 'up' || m[1] === 'down')) {
      return { lines: [`key ${m[1] === 'up' ? 'ctrl+home' : 'ctrl+end'}`], reply: `Scrolled to the ${m[1] === 'up' ? 'top' : 'bottom'}.`, status: 'Scrolling' };
    }
    let n = 5;
    if (/lot|lots/.test(amt)) n = 15;
    else if (/little|bit|slightly/.test(amt)) n = 2;
    else if (m[3]) n = 5 * (NUM_WORDS[m[3]] ?? Number(m[3]));
    return { lines: [`scroll ${m[1]} ${Math.min(50, n)}`], reply: `Scrolled ${m[1]}.`, status: `Scrolling ${m[1]}` };
  }
  m = /^(?:scroll|go|jump|skip) (?:all the way )?(?:up |down )?to (?:the )?(top|bottom|beginning|start|end)(?: of (?:the |this )?(?:page|document|doc|file))?$/.exec(l);
  if (m) {
    const top = m[1] === 'top' || m[1] === 'beginning' || m[1] === 'start';
    return { lines: [`key ${top ? 'ctrl+home' : 'ctrl+end'}`], reply: `Went to the ${top ? 'top' : 'bottom'}.`, status: 'Scrolling' };
  }
  m = /^(page (up|down))$/.exec(l);
  if (m) return { lines: [`key page${m[2]}`], reply: `Paged ${m[2]}.`, status: `Paging ${m[2]}` };

  // press / hit a key or chord
  m = /^(?:press|hit|push|tap|type the key|send the key|use)\s+(.+?)(?:\s+(\d{1,2}|once|twice|three|four|five|six|seven|eight|nine|ten)\s+times?|\s+(once|twice|thrice))?$/.exec(l);
  if (m) {
    const chord = spokenChord(m[1]);
    if (!chord) return null;
    const rep = m[2] ?? m[3];
    const n = rep ? NUM_WORDS[rep] ?? Number(rep) : 1;
    const repeat = Math.max(1, Math.min(50, n));
    const label = chord.split('+').map((k) => (k.length === 1 ? k.toUpperCase() : cap(k))).join('+');
    return {
      lines: [`key ${chord}${repeat > 1 ? `*${repeat}` : ''}`],
      reply: `Pressed ${label}${repeat > 1 ? ` ${repeat} times` : ''}.`,
      status: `Pressing ${label}`,
    };
  }

  // named shortcuts
  for (const sc of SHORTCUTS) {
    if (sc.re.test(l)) {
      if (!shortcutAllowed(sc.where, ctx.fgProcess)) return null; // app-specific meaning: let the model decide
      const rep = sc.repeat && sc.repeat > 1 ? `*${sc.repeat}` : '';
      const lines = RISKY_FAST.has(sc.chord) ? [`confirm ${sc.chord === 'win+l' ? 'Lock the PC?' : 'Continue?'}`, `key ${sc.chord}${rep}`] : [`key ${sc.chord}${rep}`];
      return { lines, reply: sc.reply, status: sc.reply.replace(/\.$/, '') };
    }
  }

  // window operations
  m = /^(close|minimi[sz]e|maximi[sz]e|restore|snap|move)\s+(.+?)$/.exec(l) ?? /^(close|minimi[sz]e|maximi[sz]e|restore)$/.exec(l);
  if (m) {
    const verb = m[1];
    let rest = (m[2] ?? '').trim();
    let side: 'left' | 'right' | null = null;
    const sm = /\s*(?:to )?(?:the )?(left|right)(?: side| half)?$/.exec(rest);
    if (sm) {
      side = sm[1] as 'left' | 'right';
      rest = rest.slice(0, sm.index).trim();
    }
    if ((verb === 'snap' || verb === 'move') && !side) return null;
    if (verb !== 'snap' && verb !== 'move' && side) return null;
    const op = side ? side : verb.startsWith('close') ? 'close' : verb.startsWith('minim') ? 'min' : verb.startsWith('maxim') ? 'max' : 'restore';
    const thisWin = !rest || /^(this|the|current|active|that)?\s*(window|app|application|program|one|it|this|that)?$/.test(rest);
    const pastVerb: Record<string, string> = { close: 'Closed', min: 'Minimized', max: 'Maximized', restore: 'Restored', left: 'Snapped left', right: 'Snapped right' };
    if (thisWin) {
      if (op === 'close' && !rest) return null; // bare "close" is ambiguous (tab? dialog?)
      return { lines: [`window ${op}`], reply: `${pastVerb[op]} the window.`, status: `${pastVerb[op].replace(/ed$/, 'ing').replace(/Snapping/, 'Snapping')}` };
    }
    if (verb === 'move') return null;
    if (REFERENTIAL.test(rest)) return null;
    const name = rest.replace(/^(the|my)\s+/, '').replace(/\s+(window|app|application)$/, '');
    const w = findWindow(name, ctx.windows);
    if (!w) return null;
    return { lines: [`window ${op} ${quote(w.title)}`], reply: `${pastVerb[op]} ${cap(name)}.`, status: `${pastVerb[op]} ${cap(name)}` };
  }

  // web search
  m = /^(?:google|search (?:google|the web|online|the internet|bing) for|look up|search for (.+?) on (?:google|the web|the internet)|web search(?: for)?)\s*(.*)$/.exec(l);
  if (m) {
    const q = (m[1] ?? m[2] ?? '').trim();
    if (!q) return null;
    const origQ = s.slice(s.toLowerCase().indexOf(q), s.toLowerCase().indexOf(q) + q.length) || q;
    return {
      lines: [`open https://www.google.com/search?q=${encodeURIComponent(origQ).replace(/%20/g, '+')}`],
      reply: `Searching the web for ${origQ}.`,
      status: 'Searching the web',
    };
  }

  // settings pages: "open display settings", "settings > display", "go to bluetooth settings"
  m = /^(?:(?:open|show|go to|take me to|launch|bring up)\s+)?(?:the\s+)?(?:windows\s+)?settings\s*(?:>|›|»|\/|:|-|,| for| to| page for)\s*(.+)$/.exec(l) ?? /^(?:open|show|go to|take me to|launch|bring up)\s+(?:the\s+|my\s+)?(.+?)\s+settings$/.exec(l) ?? /^(?:open|show|go to|launch)\s+(?:the\s+)?(?:windows\s+)?(settings)$/.exec(l);
  if (m) {
    const uri = settingsUri(m[1]);
    if (uri) {
      const what = uri === 'ms-settings:' ? 'Settings' : `${cap(normName(m[1]))} settings`;
      return { lines: [`open ${uri}`], reply: `Opened ${what}.`, status: `Opening ${what}` };
    }
    return null;
  }

  // switch to / focus a window
  m = /^(?:switch|go|change|flip|jump)(?: back)? (?:over )?to (?:the |my )?(.+?)(?: window| app)?$/.exec(l) ?? /^(?:focus|focus on|bring up|activate|show me|show)(?: the| my)? (.+?)(?: window| app)?$/.exec(l);
  if (m) {
    const name = m[1].trim();
    if (REFERENTIAL.test(name) || name.split(' ').length > 4) return null;
    if (/\b(tab|button|field|box|link|menu|option|checkbox|section|page)$/.test(name)) return null; // an element, not a window
    const w = findWindow(name, ctx.windows);
    if (w) return { lines: [`focus ${quote(w.title)}`], reply: `Switched to ${cap(name)}.`, status: `Switching to ${cap(name)}` };
    // Not open: "go to youtube" / "switch to notepad" opens it.
    const plan = openPlan(name, ctx);
    if (plan) return plan;
    return null;
  }

  // open / launch
  m = /^(?:open|launch|start|run|fire up|load|go to|navigate to|visit|bring up|pull up)\s+(?:up\s+)?(.+?)$/.exec(l);
  if (m) {
    return openPlan(m[1], ctx, s.slice(s.length - m[1].length));
  }

  return null;
}

function openPlan(what0: string, ctx: FastContext, original?: string): FastPlan | null {
  let what = what0.trim().replace(/^(the|my|a)\s+/, '');
  let orig = (original ?? what0).trim().replace(/^(the|my|a)\s+/i, '');
  what = what.replace(/\s+(app|application|program|website|web site|site|page|folder)$/, '');
  orig = orig.replace(/\s+(app|application|program|website|web site|site|page|folder)$/i, '');
  // "a new notepad window" / "another chrome window": the app itself (the executor launches a fresh instance).
  const fresh = /^(?:(?:another|a second|second|fresh)\s+(.+?)(?:\s+(?:window|instance))?|new\s+(.+?)\s+(?:window|instance))$/i;
  const fm = fresh.exec(what);
  if (fm) {
    what = (fm[1] ?? fm[2]).trim();
    const om = fresh.exec(orig);
    orig = om ? (om[1] ?? om[2]).trim() : what;
  }
  if (!what) return null;
  if (REFERENTIAL.test(what) && !/^(this pc)$/.test(what)) return null;
  if (/^[\w.-]+\.(exe|msc)$/i.test(orig)) return { lines: [`open ${orig}`], reply: `Opened ${orig}.`, status: `Opening ${orig}` };
  // URL or bare domain
  const um = /^(https?:\/\/)?([a-z0-9-]+(\.[a-z0-9-]+)+)(\/\S*)?$/i.exec(orig);
  if (um && /\.[a-z]{2,}$/i.test(um[2]) && !/\.(txt|docx?|xlsx?|pptx?|pdf|png|jpe?g|gif|lnk|bat|cmd|ps1|zip|csv|json|md)$/i.test(um[2])) {
    const url = (um[1] ? '' : 'https://') + orig;
    return { lines: [`open ${url}`], reply: `Opened ${um[2]}.`, status: `Opening ${um[2]}` };
  }
  if (FOLDERS[what]) {
    const label = cap(what.replace(/^my /, '').replace(/ folder$/, ''));
    return { lines: [`open ${FOLDERS[what]}`], reply: `Opened ${label}.`, status: `Opening ${label}` };
  }
  if (/^(windows )?settings$/.test(what)) return { lines: ['open ms-settings:'], reply: 'Opened Settings.', status: 'Opening Settings' };
  const app = findApp(what, ctx.apps);
  // By name, not launch target: the executor resolves it, focuses a running instance or launches, and verifies.
  if (app) return { lines: [`open ${quote(app.name)}`], reply: `Opened ${app.name}.`, status: `Opening ${app.name}`, _title: app.title };
  const site = SITES[normName(what)];
  if (site) return { lines: [`open ${site.url}`], reply: `Opened ${site.title}.`, status: `Opening ${site.title}`, _title: site.title };
  return null;
}

/* ----------------------------- dictation ------------------------------------ */

/** Spoken punctuation in dictated text: "dear team comma new line the release moves period" -> "dear team,\nthe release moves." */
export function spokenPunctuation(text: string): string {
  return text
    .replace(/\s*\b(new paragraph)\b\s*/gi, '\n\n')
    .replace(/\s*\b(new line|newline|next line)\b\s*/gi, '\n')
    .replace(/\s*\b(comma)\b/gi, ',')
    .replace(/\s*\b(period|full stop)\b/gi, '.')
    .replace(/\s*\b(question mark)\b/gi, '?')
    .replace(/\s*\b(exclamation (?:mark|point))\b/gi, '!')
    .replace(/\s*\b(semicolon)\b/gi, ';')
    .replace(/\s*\b(colon)\b/gi, ':')
    .replace(/([,.;:!?])(?=[^\s\n,.;:!?])/g, '$1 ')
    .replace(/ +\n/g, '\n')
    .replace(/\n +/g, '\n')
    .trim();
}

/* ----------------------------- not installed --------------------------------- */

const NOT_APP_WORDS = /\b(menu|tab|tabs|file|files|folder|button|page|settings|window|link|document|doc|website|site|email|message|chat|channel|profile|post|item|list|first|second|last|next|previous|it|this|that|them|one|new)\b/i;

/**
 * "open photoshop" when nothing installed, open or on the site list matches: answer locally
 * instead of a model round trip. Only for app-like names (1-3 words) and once the app list is known.
 */
export function notInstalledReply(raw: string, ctx: FastContext): string | null {
  if (ctx.apps.length < 10) return null; // app list not loaded yet: do not guess
  const s = stripFillers(raw);
  const m = /^(?:open|launch|start|run|fire up|load)\s+(?:up\s+)?(?:my\s+|the\s+)?(.+?)(?:\s+(?:app|application|program))?$/i.exec(s);
  if (!m) return null;
  const name = m[1].trim();
  const words = name.split(/\s+/);
  if (words.length > 3 || NOT_APP_WORDS.test(name) || /[\\/:.]/.test(name)) return null;
  if (findApp(name, ctx.apps) || SITES[normName(name)] || findWindow(name, ctx.windows) || settingsUri(name) || FOLDERS[normName(name)]) return null;
  const q = normName(name);
  let best: { n: string; s: number } | null = null;
  for (const a of ctx.apps) {
    const n = normName(a.name);
    const s = 1 - damerau(q, n) / Math.max(q.length, n.length, 1);
    if (!best || s > best.s) best = { n: a.name, s };
  }
  const nice = name.replace(/\b\w/g, (c) => c.toUpperCase());
  return best && best.s >= 0.6 ? `${nice} isn't installed. Did you mean ${best.n}?` : `${nice} isn't installed on this PC.`;
}

/* ----------------------------- entry point ---------------------------------- */

const SEPARATORS = /\s*(?:,\s*and then|,\s*then|\s+and then|\s+then|,\s*and|\s+and|,)\s+/gi;
/** A separator followed by a second action verb. */
const COMPOUND_RE = /(?:,|\s(?:and|then|after that|and then|and also|also))\s+(?:then\s+|also\s+)?(?:open|click|press|hit|tap|type|write|search|google|go|close|select|copy|paste|send|scroll|save|find|play|switch|tell|show|read|reply|delete|launch|start|run|take|pick|choose|check|look|make|move|put|add|remove|set|turn|navigate|visit|enter|submit|download|print|share|minimi[sz]e|maximi[sz]e|snap|focus|zoom|refresh|reload|undo|redo|mute|pause|watch|listen|email|message|call|book|buy|order|sign|log|fill|drag|bring)\b/i;

/** Matches a request to a local plan, or null when the model should handle it. */
export function matchFastPath(raw: string, ctx: FastContext): FastPlan | null {
  const s = stripFillers(raw);
  if (!s || (s.length > 160 && !/^(type|dictate)\b/i.test(s)) || s.length > 4000) return null; // long dictation is fine
  if (/\b(if|unless|when|whenever|until|after|before|because|while|maybe|should i|how|why|what|which|who|where|can i)\b/i.test(s) && !/^(type|dictate)\b/i.test(s)) return null;
  const dictation = /^(type|dictate)\b/i.test(s);
  // "X and Y" with a second action: never let a single-command rule swallow the whole sentence
  // ("search the web for pizza and open the first result" must not search for "pizza and open ...").
  const compound = !dictation && COMPOUND_RE.test(s);
  if (!compound) {
    const one = matchOne(s, ctx);
    if (one) return finish(one);
  }
  // "X and Y": exactly two fast commands.
  if (dictation) return null;
  SEPARATORS.lastIndex = 0;
  let sep: RegExpExecArray | null;
  while ((sep = SEPARATORS.exec(s))) {
    const left = s.slice(0, sep.index).trim();
    const right = s.slice(sep.index + sep[0].length).trim();
    if (!left || !right) continue;
    const a = matchOne(left, ctx);
    if (!a) continue;
    const b = matchOne(right, ctx);
    if (!b) continue;
    const title = a._title;
    const lines = [...a.lines];
    const opened = a.lines.some((x) => x.startsWith('open ')) || a.lines.some((x) => x.startsWith('focus '));
    if (opened) {
      // Keys/typing must land in the window that was just opened: wait for it.
      if (title) lines.push(`wait ${quote(title)}`);
      else if (a.lines[0].startsWith('focus ')) lines.push('wait');
      else return null;
    }
    lines.push(...b.lines);
    return finish({ lines, reply: joinReplies(a.reply, b.reply), status: a.status });
  }
  return null;
}

function finish(p: FastPlan): FastPlan {
  return { lines: p.lines, reply: p.reply, status: p.status };
}

function joinReplies(a: string, b: string): string {
  return `${a.replace(/\.$/, '')}, then ${b[0].toLowerCase()}${b.slice(1)}`;
}
