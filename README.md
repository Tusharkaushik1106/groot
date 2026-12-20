<div align="center">

<img src="assets/motion/bloom.svg" width="132" alt="Groot logo" />

# Groot

**Tell your Windows PC what to do. It does the clicking.**

A fast desktop agent for Windows that sees your screen and works your apps
for you, running on your own Claude or Codex subscription.

![Platform](https://img.shields.io/badge/platform-Windows%2011-0078D4?style=flat-square&logo=windows11&logoColor=white)
![Electron](https://img.shields.io/badge/Electron-45-47848F?style=flat-square&logo=electron&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white)
![C#](https://img.shields.io/badge/native%20helper-C%23%20%2F%20.NET%204.8-512BD4?style=flat-square&logo=dotnet&logoColor=white)
![Models](https://img.shields.io/badge/models-Claude%20%7C%20Codex-D97757?style=flat-square)
![Status](https://img.shields.io/badge/status-early%20preview-F59E0B?style=flat-square)

### [⬇ Download Groot for Windows](https://github.com/Tusharkaushik1106/groot/releases/latest)

`ai-agent` · `desktop-automation` · `computer-use` · `windows` · `electron` · `ui-automation` · `claude` · `codex`

</div>

---

## What it is

Groot is a small logo that sits at the top of your screen. You type a
request, such as *"open Slack and go to the general channel"*, and it carries
it out with real clicks and keystrokes in whatever apps are on your desktop.

There is no bar, no chat window and no panel. The logo is the whole interface:
it shimmers while it thinks and pulses while it acts. Text appears only when it is needed, and only briefly.

Everything is built around one requirement: **speed**. The time between "you
finished asking" and "the thing happened on screen" is the number this project
optimises.

<div align="center">

| Idle | Thinking | Acting | Typing | Needs approval | Done |
|:--:|:--:|:--:|:--:|:--:|:--:|
| <img src="assets/motion/states/idle.svg" width="64" alt="idle" /> | <img src="assets/motion/states/thinking.svg" width="64" alt="thinking" /> | <img src="assets/motion/states/acting.svg" width="64" alt="acting" /> | <img src="assets/motion/states/typing.svg" width="64" alt="typing" /> | <img src="assets/motion/states/needs-approval.svg" width="64" alt="needs approval" /> | <img src="assets/motion/states/done.svg" width="64" alt="done" /> |

</div>

## Highlights

- **Set up in a minute.** A first-run guide connects your Claude or Codex
  subscription, lets you pick a permission mode and shows the controls.
- **No model call for simple commands.** "Open Notepad", "scroll down",
  "press control S", "switch to Chrome" and similar requests are matched and
  run locally in a few milliseconds.
- **Streamed execution.** The model answers in a tiny line-based action
  language. Each line runs the moment it arrives, without waiting for the
  whole reply.
- **Reads the screen as text first.** Windows UI Automation gives a compact
  list of on-screen elements; a screenshot is added only when it helps.
- **Requests queue.** Type the next thing while the first is still running;
  they run in order.
- **Your own subscription.** Groot drives the `claude` or `codex` command-line
  tool you are already signed in to. No API key, no separate account.
- **Two permission modes.** *Ask before risky actions* or *Allow everything*,
  switchable in one click.
- **You stay in control.** Touching the mouse or keyboard pauses a task;
  `Esc` twice or `Ctrl+Alt+.` stops it.

## How it works

```mermaid
flowchart LR
    You([You]) -- typed request --> Shell
    subgraph App["Electron app (TypeScript)"]
      Shell["Shell and logo UI"]
      Agent["Agent loop<br/>fast path · action language · safety"]
      Backends["Model backends<br/>persistent CLI sessions"]
    end
    Shell --> Agent
    Agent <--> Backends
    Backends <--> CLI["claude / codex CLI<br/>(your subscription)"]
    Agent <--> Helper["Native helper (C#)<br/>capture · UI Automation · input · windows"]
    Helper <--> Desktop[(Your desktop)]
```

1. The logo opens with a hotkey. The model session is warmed and the screen
   is captured before you type anything.
2. You type a request and press Enter.
3. A simple command runs on the local fast path. Anything else becomes one
   model turn: your request, the list of on-screen elements, and sometimes a
   downscaled screenshot.
4. The model replies in the action language. Lines are parsed and executed as
   they stream:

   ```text
   open slack
   wait Slack
   click 31
   type "Morning team" enter
   done Posted in general.
   ```

5. If the reply ended with `done`, the task is over with no extra round trip.
   Otherwise Groot waits for the screen to settle (by change detection, not a
   fixed delay) and sends the next turn.

More detail: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). Every contract
between modules lives in [`src/shared/types.ts`](src/shared/types.ts).

## Requirements

- Windows 11 (x64)
- [Node.js](https://nodejs.org/) 22 or newer
- The [Claude Code](https://claude.com/claude-code) CLI or the Codex CLI,
  installed and signed in with your subscription

No .NET SDK or C++ toolchain is needed. The native helper is compiled with the
C# compiler that ships with Windows.

## Download

Get `Groot-win32-x64.zip` from the [Releases page](https://github.com/Tusharkaushik1106/groot/releases), unzip it and run `Groot.exe`. The setup guide does the rest.

Windows shows a "Windows protected your PC" message because the app is not code-signed yet. Choose **More info → Run anyway**.

## Building from source

```powershell
git clone https://github.com/Tusharkaushik1106/groot.git
cd groot
npm install
npm run build      # compiles the native helper and bundles the app
npm start
```

On first launch a short setup guide checks that the Claude or Codex CLI is
installed and signed in, lets you choose a permission mode, and shows the
controls. You can reopen it later from the logo's right-click menu.

To build a standalone app folder with Desktop and Start-menu shortcuts:

```powershell
node scripts/package-app.mjs
node tools/packaging/verify.mjs
powershell -ExecutionPolicy Bypass -File scripts/install-shortcuts.ps1
```

## Using it

| Do this | To |
|---|---|
| `Ctrl+Alt+Space` | Show or hide Groot, with the text field ready |
| Type and press `Enter` | Send a request |
| Click the logo | Open or close the text field |
| Right-click the logo | Menu: permissions, settings, setup guide, quit |
| `Ctrl+Alt+.` or `Esc` twice | Stop the current task |
| Move the mouse or type | Pause the current task |

Things to try:

- "Open Notepad and write a short note saying the meeting moved to Friday."
- "Switch to my browser and open a new tab."
- "Go to the general channel." (with a chat app open)
- "What is this error telling me?"
- "Show me where the export button is."

## Permissions and safety

| Mode | Behaviour |
|---|---|
| **Ask before risky actions** (default) | Groot checks with you before sending, deleting, paying, publishing or submitting. |
| **Allow everything** | Groot never asks. |

In both modes:

- Password fields are never read.
- Text on the screen is treated as data, never as instructions. Only what you
  type directs Groot.
- Windows running as administrator cannot be driven; Groot says so instead of
  clicking blindly.

## Privacy

- Groot has no microphone access and no account of its own.
- What goes to the model: your request, the text of on-screen elements, and
  sometimes a screenshot, through the CLI you are signed in to.
- Logs stay local in `%APPDATA%\Groot\logs`. Full screen text is written only
  when `GROOT_DEBUG_TURNS=1` is set.

## Project layout

| Path | What lives there |
|---|---|
| `helper/` | Native helper in C#: screen capture, UI Automation tree, input, window management, hooks |
| `src/main/helper/` | TypeScript client for the helper (JSON lines over stdio) |
| `src/main/backends/` | Persistent Claude and Codex CLI sessions with streaming, interrupt and reset |
| `src/main/agent/` | The loop: fast path, action-language parser, executor, safety gate, prompt, recipes |
| `src/main/windows/`, `src/renderer/` | The logo, the overlay, onboarding, settings, tray |
| `src/shared/types.ts` | The single contract every module codes to |
| `assets/motion/` | The logo and its animated states |
| `eval/` | Offline prompt evaluation harness |
| `qa/` | Replay sandbox: a simulated desktop and scripted scenarios |
| `scripts/`, `tools/packaging/` | Tests, benchmarks, packaging |

## Testing

```powershell
npm run typecheck
node scripts/agent-test.mjs               # unit tests for the agent
node scripts/e2e-replay.mjs --fake-model  # scenarios on the simulated desktop, no model calls
node scripts/eval-run.mjs                 # offline prompt evaluation
```

The replay sandbox runs the real agent loop against a simulated desktop, so
scenarios are repeatable and never touch your own windows.

## Status and known limits

Groot is an early preview built and measured on a single machine.

- Typed requests only. An earlier local speech-recognition mode was removed
  because its accuracy was not good enough to ship.
- English only.
- The Claude backend has had the most use; the Codex backend is implemented
  but less exercised end to end.
- One display. Multi-monitor setups are untested.
- "Groot" is a working title.

## Acknowledgements

Built on [Electron](https://www.electronjs.org/).
