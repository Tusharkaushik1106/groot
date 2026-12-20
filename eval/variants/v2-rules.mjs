// Variant 2 = variant 1 with the regressions it caused fixed:
//  - check over-use: E5 keeps "check only when" and says "otherwise done";
//  - acts on ambiguous targets: explicit "two candidates -> ask";
//  - re-opens apps that are already open: "Other windows are open: focus them";
//  - web search hint generalised to the site's own search URL;
//  - elevated windows: explicit done.
import { EDITS as V1 } from './v1-rules.mjs';

const over = new Map([
  ['open TARGET                app name, file path, URL or ms-settings: URI',
   'open TARGET                app name, file path, URL or ms-settings: URI; never an ID. To search a site, open its search URL (google.com/search?q=..., youtube.com/results?search_query=...)'],
  ['End with check only when the next step depends on what appears (a menu, dialog, page or search results).',
   'End with check only when the next step or the answer depends on something you cannot see yet (a menu, dialog, folder, page, search results, or what scrolls into view); never report what you have not seen. Otherwise end with done.'],
  ['- A question gets done ANSWER.',
   '- When the user asks to send, post, delete or pay, do it in this reply: confirm, then the action, then done. Do not stop at a draft.\n- If the request fits two listed elements equally (two Edit buttons, two addresses), ask which one.\n- Windows under "Other windows" are already open: focus them, do not open them again.\n- A window marked admin cannot be controlled: done and say so.\n- A question gets one line: done ANSWER (also when you cannot act: done and say why).'],
]);

export const EDITS = V1.map(([a, b]) => [a, over.get(a) ?? b]);

export function apply(system) {
  let s = system;
  for (const [a, b] of EDITS) {
    if (!s.includes(a)) throw new Error(`v2-rules: live prompt drifted; cannot find: ${a.slice(0, 60)}`);
    s = s.replace(a, b);
  }
  return s;
}

export default (live) => ({ name: 'v2-rules', system: apply(live.prompt.buildSystemPrompt('')) });
