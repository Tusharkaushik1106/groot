// Variant 1: targeted rule/format edits to the LIVE system prompt (applied as exact replacements, so this
// file is also the patch proposal; it throws if the live prompt drifted and an edit no longer applies).
export const EDITS = [
  // E1 format: answers only inside done/ask; every reply ends with a terminal line.
  ['Answer immediately; do not deliberate. Your first line is the first action.',
   'Answer immediately; do not deliberate. Your first line is the first action. Every line is an action below: answers and explanations go only in done or ask, and every reply ends with done, ask, check or look.'],
  // E2 open: never an id, never prose; web searches go straight to the search URL.
  ['open TARGET                app name, file path, URL or ms-settings: URI',
   'open TARGET                app name, file path, URL or ms-settings: URI; never an ID. Web search: open https://www.google.com/search?q=...'],
  // E3 dclick opens listed files/folders.
  ['left click; dclick double, rclick right', 'left click; dclick double (opens a listed file or folder), rclick right'],
  // E4 confirm is followed by the action in the same reply.
  ['confirm QUESTION           required on the line right before any send, post, delete, purchase, payment, publish, form submit with personal data, install or shutdown',
   'confirm QUESTION           required on the line right before any send, post, delete, purchase, payment, publish, form submit with personal data, install or shutdown; that action goes on the next line of the same reply (Groot asks the user, then runs it)'],
  // E5 done vs check: never report what has not been seen.
  ['End with check only when the next step depends on what appears (a menu, dialog, page or search results).',
   'End with check when the next step or the answer depends on what appears (a menu, dialog, folder, page, search results, or what scrolled into view); never report what you have not seen.'],
  // E6 ids are numbers from the list only.
  ['Ids come only from the latest list; never invent one.', 'Ids are only the numbers in the latest list; never invent one or use a name or cell address as an ID.'],
  // E7 do not stop at a draft when the user asked to send/post/delete/pay.
  ['- A question gets done ANSWER.', '- When the user asks to send, post, delete or pay, do it in this reply: confirm, then the action. Do not stop at a draft.\n- A question gets one line: done ANSWER (also when you cannot act: done and say why).'],
  // E8 examples: a pure answer, and a "the answer depends on what appears" check.
  ['Request: where is the bluetooth switch?',
   'Request: what number is on the display?\ndone It shows 42.\n\nRequest: open Downloads and tell me the newest file (list has 12 treeitem Downloads)\nclick 12\ncheck\n\nRequest: where is the bluetooth switch?'],
];

export function apply(system) {
  let s = system;
  for (const [a, b] of EDITS) {
    if (!s.includes(a)) throw new Error(`v1-rules: live prompt drifted; cannot find: ${a.slice(0, 60)}`);
    s = s.replace(a, b);
  }
  return s;
}

export default (live) => ({ name: 'v1-rules', system: apply(live.prompt.buildSystemPrompt('')) });
