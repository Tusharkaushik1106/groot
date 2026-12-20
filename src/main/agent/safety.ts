/**
 * Local safety checks, independent of the model. One table of risky patterns,
 * word-boundary matched, with explicit exclusions for obvious false positives.
 */
import type { UiElement } from '../../shared/types';

export interface RiskRule {
  /** Matched against element names (and launch targets), word-boundary, case-insensitive. */
  re: RegExp;
  /** Short reason shown in the approval prompt ("send", "delete" ...). */
  what: string;
  /** Names that contain the pattern but are low risk. */
  except?: RegExp;
}

const W = (s: string) => new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${s})(?=$|[^\\p{L}\\p{N}])`, 'iu');

/** The risk table. Keep it in one place; tests in safety.test.ts. */
export const RISK_RULES: RiskRule[] = [
  { re: W('send|send now|send email|send message'), what: 'send', except: W('send feedback|send to back|send backward|send a smile|send a frown|send to onenote|send keys') },
  { re: W('post|post comment|post reply|tweet|retweet|repost|reply all|reply to all'), what: 'post', except: W('post-it|posts|postal|postcode|post office|posted') },
  { re: W('publish|publish now|go live|make public|share publicly'), what: 'publish' },
  { re: W('submit|submit order|submit payment|submit application|submit form'), what: 'submit', except: W('submit feedback|submit a search|submit search') },
  { re: W('delete|delete permanently|delete forever|permanently delete|delete account|delete all'), what: 'delete', except: W('delete key|undo delete|deleted items|deleted') },
  { re: W('remove|remove account|remove device|remove all'), what: 'remove', except: W('remove formatting|remove filter|remove highlight|remove from view|remove bookmark') },
  { re: W('discard|discard changes|discard draft|don\'t save|do not save'), what: 'discard' },
  { re: W('empty recycle bin|empty trash|empty bin|empty folder|clear all data|clear browsing data|erase|wipe|factory reset|reset this pc'), what: 'erase' },
  { re: W('format|format disk|format drive'), what: 'format', except: W('format painter|format cells|formatting|text format|number format|format as table|date format|file format|format options|format shape') },
  { re: W('uninstall|install|run installer|install now|update and restart'), what: 'install', except: W('installed|installed apps|installation folder') },
  { re: W('pay|pay now|buy|buy now|purchase|place order|place your order|checkout|check out|confirm payment|confirm order|confirm purchase|complete purchase|complete order|subscribe|upgrade now|donate|add payment method'), what: 'pay', except: W('paypal|payment methods|pay attention|buy again|buying guide|paid|payslip|payroll') },
  { re: W('transfer|transfer money|send money|wire|withdraw'), what: 'transfer', except: W('transfer files|file transfer') },
  { re: W('sign out everywhere|sign out of all|log out of all|sign out all|revoke|change password|reset password|disable two-factor|turn off two-factor|remove security key'), what: 'security' },
  { re: W('shut down|shutdown|restart|reboot|power off|sleep|hibernate|log off|sign out'), what: 'power', except: W('restart app|restart required') },
  { re: W('accept and continue|i agree|accept terms|agree and continue|accept all'), what: 'agree' },
];

/** Families that make Enter (submit of the focused form) risky when present as a button in the window. */
const ENTER_SENSITIVE = new Set(['send', 'post', 'pay', 'publish', 'transfer']);

export function matchRisk(name: string): RiskRule | null {
  const n = name.trim();
  if (!n) return null;
  for (const r of RISK_RULES) {
    if (r.re.test(n) && !(r.except && r.except.test(n))) return r;
  }
  return null;
}

const ACTIONABLE_ROLES = new Set(['button', 'menuitem', 'link', 'splitbutton', 'listitem', 'hyperlink', 'checkbox', 'radiobutton', 'tabitem', 'treeitem', 'dataitem', 'image', 'custom', 'text', 'group']);

/** Is clicking this element risky? Text inputs and documents never are (clicking only focuses them). */
export function elementRisk(el: Pick<UiElement, 'role' | 'name' | 'flags'>): RiskRule | null {
  if (el.role === 'edit' || el.role === 'document' || el.role === 'combobox' || el.role === 'scrollbar' || el.role === 'slider') return null;
  if (!ACTIONABLE_ROLES.has(el.role)) {
    // Unknown roles: still check the name, but only for clearly actionable flags.
    if (!/[ie]/.test(el.flags)) return null;
  }
  // Links/listitems named like long sentences are usually content, not commands.
  if ((el.role === 'link' || el.role === 'listitem' || el.role === 'text' || el.role === 'treeitem' || el.role === 'dataitem') && el.name.split(/\s+/).length > 4) return null;
  return matchRisk(el.name);
}

/**
 * Is pressing this chord risky in this window?
 * - win+l locks the PC.
 * - shift+delete permanently deletes in Explorer.
 * - enter / ctrl+enter / alt+s while the window shows a Send/Post/Pay button (chat, mail, checkout).
 * - delete / backspace in a text field is never risky; delete outside a text field with a selection in Explorer
 *   moves to the recycle bin (recoverable) - not flagged.
 */
export function keyRisk(chord: string, ctx: { focused?: Pick<UiElement, 'role' | 'name' | 'flags'> | null; windowElements: Pick<UiElement, 'role' | 'name' | 'flags'>[] }): string | null {
  const c = chord.toLowerCase();
  if (c === 'win+l') return 'Lock the PC?';
  if (c === 'shift+delete') {
    const f = ctx.focused;
    if (f && (f.role === 'edit' || f.role === 'document')) return null;
    return 'Permanently delete the selected items?';
  }
  if (c === 'alt+f4' || c === 'ctrl+w') return null; // apps prompt before losing work
  if (c === 'enter' || c === 'ctrl+enter' || c === 'alt+s') {
    const f = ctx.focused;
    // Enter in a multi-line document is a newline (except chat composers, which are usually edits/documents next to a Send button).
    const sendBtn = ctx.windowElements.find((e) => {
      if (e.role !== 'button' && e.role !== 'splitbutton') return false;
      if (/d/.test(e.flags)) return false;
      const r = elementRisk(e);
      return !!r && ENTER_SENSITIVE.has(r.what);
    });
    if (!sendBtn) {
      if (c === 'enter' && f && (f.role === 'button' || f.role === 'menuitem')) {
        const r = elementRisk(f);
        if (r) return `${capital(r.what)}: "${f.name}"?`;
      }
      return null;
    }
    if (c === 'alt+s' && !/send/i.test(sendBtn.name)) return null;
    return `Press ${c === 'enter' ? 'Enter' : c}? Here it may trigger "${elementVerb(sendBtn.name)}".`;
  }
  return null;
}

function elementVerb(name: string): string {
  return name.length > 40 ? name.slice(0, 40) + '…' : name;
}
function capital(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/** Launch targets that are risky to open (installers, scripts). */
export function launchRisk(target: string): string | null {
  const t = target.toLowerCase();
  if (/\.(msi|msix|appx|bat|cmd|ps1|vbs|reg)(\s|$|")/.test(t) || /(^|[\\/])setup[^\\/]*\.exe$/.test(t) || /install[^\\/]*\.exe$/.test(t)) return `Run ${target}?`;
  if (/^shutdown(\.exe)?\b/.test(t)) return 'Shut down the PC?';
  return null;
}

/* ----------------------------- passwords ------------------------------------ */

/**
 * Text may go into a password field only if the user literally said/typed it in this request.
 * Comparison ignores case and surrounding whitespace but requires the full string to appear.
 */
export function passwordTextAllowed(text: string, userTexts: string[]): boolean {
  const t = text.trim();
  if (!t) return false;
  return userTexts.some((u) => u.includes(t) || u.toLowerCase().includes(t.toLowerCase()));
}

/* ----------------------------- utterance intents ---------------------------- */

function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .replace(/\b(hey|ok|okay)?\s*groot\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOP_RE = /^(please )?(stop|stop it|stop that|stop now|cancel|cancel that|cancel it|never ?mind|forget it|abort|halt|quit it|enough|that's enough|hold on|wait stop|no stop|stop stop)( please| now| it)?$/;
const YES_RE = /^(yes|yeah|yep|yup|sure|ok|okay|go ahead|go for it|do it|confirm|confirmed|approve|approved|send it|proceed|continue|yes please|yes go ahead|please do|affirmative|correct|right|fine|alright|all right)( please| it| now)?$/;
const NO_RE = /^(no|nope|nah|don't|do not|cancel|stop|deny|denied|decline|no thanks|no thank you|don't do it|do not do it|never ?mind|abort|wait|hold on|not now)( please| it| that)?$/;

export function isStopUtterance(s: string): boolean {
  return STOP_RE.test(norm(s));
}
export function isYesUtterance(s: string): boolean {
  return YES_RE.test(norm(s));
}
export function isNoUtterance(s: string): boolean {
  return NO_RE.test(norm(s));
}
