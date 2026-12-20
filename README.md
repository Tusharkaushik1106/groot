<div align="center">

<img src="assets/motion/bloom.svg" width="132" alt="Groot logo" />

# Groot

**Talk to your Windows PC. It does the clicking.**

A fast voice and text desktop agent for Windows that sees your screen and
works your apps for you, running on your own Claude or Codex subscription.

![Platform](https://img.shields.io/badge/platform-Windows%2011-0078D4?style=flat-square&logo=windows11&logoColor=white)
![Electron](https://img.shields.io/badge/Electron-45-47848F?style=flat-square&logo=electron&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white)
![C#](https://img.shields.io/badge/native%20helper-C%23%20%2F%20.NET%204.8-512BD4?style=flat-square&logo=dotnet&logoColor=white)
![Speech](https://img.shields.io/badge/speech-local%20%26%20offline-2EA043?style=flat-square)
![Models](https://img.shields.io/badge/models-Claude%20%7C%20Codex-D97757?style=flat-square)
![Status](https://img.shields.io/badge/status-early%20preview-F59E0B?style=flat-square)

`voice-agent` · `desktop-automation` · `computer-use` · `windows` · `electron` · `ui-automation` · `speech-to-text` · `claude` · `codex`

</div>

---

## What it is

Groot is a small logo that sits at the top of your screen. You speak or type a
request, such as *"open Slack and go to the general channel"*, and it carries
it out with real clicks and keystrokes in whatever apps are on your desktop.

There is no bar, no chat window and no panel. The logo is the whole interface:
it glows with your voice while it listens, shimmers while it thinks, and
pulses while it acts. Text appears only when it is needed, and only briefly.

Everything is built around one requirement: **speed**. The time between "you
finished asking" and "the thing happened on screen" is the number this project
optimises.

<div align="center">

| Listening | Thinking | Acting | Typing | Needs approval | Done |
|:--:|:--:|:--:|:--:|:--:|:--:|
| <img src="assets/motion/states/listening.svg" width="64" alt="listening" /> | <img src="assets/motion/states/thinking.svg" width="64" alt="thinking" /> | <img src="assets/motion/states/acting.svg" width="64" alt="acting" /> | <img src="assets/motion/states/typing.svg" width="64" alt="typing" /> | <img src="assets/motion/states/needs-approval.svg" width="64" alt="needs approval" /> | <img src="assets/motion/states/done.svg" width="64" alt="done" /> |

</div>

## Highlights

- **Acts while you are still speaking.** A complete first step ("open Slack…")
  starts at once; the rest of your sentence follows as further steps of the
  same task.
- **No model call for simple commands.** "Open Notepad", "scroll down",
  "press control S", "switch to Chrome" and similar requests are matched and
  run locally in a few milliseconds.
- **Streamed execution.** The model answers in a tiny line-based action
  language. Each line runs the moment it arrives, without waiting for the
  whole reply.
- **Reads the screen as text first.** Windows UI Automation gives a compact
  list of on-screen elements; a screenshot is added only when it helps.
- **Local, offline speech recognition.** Your audio never leaves the PC. Names
  and labels currently on screen are used to bias recognition.
- **Your own subscription.** Groot drives the `claude` or `codex` command-line
  tool you are already signed in to. No API key, no separate account.
- **Two permission modes.** *Ask before risky actions* or *Allow everything*,
  switchable in one click.
- **You stay in control.** Touching the mouse or keyboard pauses a task;
  `Esc` twice or `Ctrl+Alt+.` stops it.

## How it works

```mermaid
flowchart LR
    You([You]) -- voice / text --> Shell
    subgraph App["Electron app (TypeScript)"]
      Shell["Shell and logo UI"]
      Voice["Voice<br/>local speech-to-text"]
      Agent["Agent loop<br/>fast path · action language · safety"]
      Backends["Model backends<br/>persistent CLI sessions"]
    end
    Voice --> Agent
    Shell --> Agent
    Agent <--> Backends
    Backends <--> CLI["claude / codex CLI<br/>(your subscription)"]
    Agent <--> Helper["Native helper (C#)<br/>capture · UI Automation · input · windows"]
    Helper <--> Desktop[(Your desktop)]
```

1. The logo opens with a hotkey. The model session is warmed and the screen
   is captured before you say anything.
2. While you speak, a local model transcribes continuously.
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
- A microphone, for voice

No .NET SDK or C++ toolchain is needed. The native helper is compiled with the
C# compiler that ships with Windows.

## Getting started

```powershell
git clone https://github.com/Tusharkaushik1106/groot.git
cd groot
npm install
npm run build      # compiles the native helper and bundles the app
npm start
```

The speech model (about 470 MB) downloads on first run into
`%APPDATA%\Groot\models`.

To build a standalone app folder with Desktop and Start-menu shortcuts:

```powershell
node scripts/package-app.mjs
node tools/packaging/verify.mjs
powershell -ExecutionPolicy Bypass -File scripts/install-shortcuts.ps1
```

## Using it

| Do this | To |
|---|---|
| `Ctrl+Alt+Space` | Show or hide Groot |
| Click the logo | Start or stop listening |
| Double-click the logo, or `Ctrl+Alt+T` | Type a request instead |
| Right-click the logo | Menu: permissions, settings, clear drawings, quit |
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
  say or type directs Groot.
- While you are still mid-sentence, risky actions wait until you finish
  speaking, so "send it… no, wait" cannot fire early.
- Windows running as administrator cannot be driven; Groot says so instead of
  clicking blindly.

## Privacy

- Speech is recognised on your PC. Audio is not uploaded.
- What goes to the model: your request, the text of on-screen elements, and
  sometimes a screenshot, through the CLI you are signed in to.
- Logs stay local in `%APPDATA%\Groot\logs`. Full screen text is written only
  when `GROOT_DEBUG_TURNS=1` is set.

## Project layout

| Path | What lives there |
|---|---|
| `helper/` | Native helper in C#: screen capture, UI Automation tree, input, window management, hooks, text-to-speech |
| `src/main/helper/` | TypeScript client for the helper (JSON lines over stdio) |
| `src/main/backends/` | Persistent Claude and Codex CLI sessions with streaming, interrupt and reset |
| `src/main/agent/` | The loop: fast path, action-language parser, executor, safety gate, prompt, recipes |
| `src/main/voice/` | Voice-activity detection, speech-to-text, endpointing, hint biasing |
| `src/main/windows/`, `src/renderer/` | The logo, the overlay, settings, tray |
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
node scripts/voice-bench.mjs              # speech accuracy and latency
```

The replay sandbox runs the real agent loop against a simulated desktop, so
scenarios are repeatable and never touch your own windows.

## Status and known limits

Groot is an early preview built and measured on a single machine.

- English only.
- Speech accuracy has been measured on synthetic accented voices, not on a
  broad set of real speakers.
- The Claude backend has had the most use; the Codex backend is implemented
  but less exercised end to end.
- One display. Multi-monitor setups are untested.
- "Groot" is a working title.

## Acknowledgements

Speech recognition uses [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)
with NVIDIA Parakeet and Silero VAD models. The app is built on
[Electron](https://www.electronjs.org/).
