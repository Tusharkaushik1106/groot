<div align="center">

<a href="https://github.com/Tusharkaushik1106/groot/releases/latest">
  <img src="docs/images/hero.svg" width="100%" alt="Groot. Talk to your Windows PC. It does the clicking." />
</a>

<br /><br />

<a href="https://github.com/Tusharkaushik1106/groot/releases/latest"><img src="https://img.shields.io/badge/Download%20for%20Windows-20B59A?style=for-the-badge&logo=windows11&logoColor=white" alt="Download for Windows" /></a>

<br /><br />

<img src="https://img.shields.io/github/v/release/Tusharkaushik1106/groot?style=flat-square&color=20B59A&label=release" alt="Latest release" />
<img src="https://img.shields.io/github/downloads/Tusharkaushik1106/groot/total?style=flat-square&color=20B59A&label=downloads" alt="Downloads" />
<img src="https://img.shields.io/badge/platform-Windows%2011-0078D4?style=flat-square&logo=windows11&logoColor=white" alt="Windows 11" />
<img src="https://img.shields.io/badge/speech-local%20%26%20offline-2EA043?style=flat-square" alt="Local, offline speech" />
<img src="https://img.shields.io/badge/models-Claude%20%7C%20Codex-D97757?style=flat-square" alt="Claude or Codex" />
<img src="https://img.shields.io/badge/Electron-45-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron 45" />
<img src="https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
<img src="https://img.shields.io/badge/helper-C%23%20%2F%20.NET%204.8-512BD4?style=flat-square&logo=dotnet&logoColor=white" alt="C# helper" />

<br /><br />

[**Download**](#-download) &nbsp;·&nbsp; [**What it does**](#-what-it-does) &nbsp;·&nbsp; [**How it works**](#-how-it-works) &nbsp;·&nbsp; [**Using it**](#-using-it) &nbsp;·&nbsp; [**Safety**](#-permissions-and-safety) &nbsp;·&nbsp; [**Build from source**](#-build-from-source)

</div>

<br />

> **Groot is a small logo at the top of your screen.** Say what you want done,
> such as *"open Slack and go to the general channel"*, and it does it with
> real clicks and keystrokes in the apps already on your desktop. It runs on
> the Claude or Codex subscription you already have.

<br />

## ✨ What it does

<table>
<tr>
<td width="33%" valign="top" align="center">
<img src="assets/motion/states/listening.svg" width="60" alt="" /><br />
<b>Acts while you talk</b><br />
<sub>The first step of a long sentence starts before you finish saying it. The rest follows as further steps of the same task.</sub>
</td>
<td width="33%" valign="top" align="center">
<img src="assets/motion/states/acting.svg" width="60" alt="" /><br />
<b>Instant for simple things</b><br />
<sub>"Open Notepad", "scroll down", "switch to Chrome" are matched and run locally. No model call, no wait.</sub>
</td>
<td width="33%" valign="top" align="center">
<img src="assets/motion/states/thinking.svg" width="60" alt="" /><br />
<b>Streamed for everything else</b><br />
<sub>The model answers in a tiny action language. Each line runs the moment it arrives, not after the whole reply.</sub>
</td>
</tr>
<tr>
<td width="33%" valign="top" align="center">
<img src="assets/motion/states/idle.svg" width="60" alt="" /><br />
<b>Speech stays on your PC</b><br />
<sub>Recognition is local and offline. Names and labels on your screen help it hear you correctly.</sub>
</td>
<td width="33%" valign="top" align="center">
<img src="assets/motion/states/needs-approval.svg" width="60" alt="" /><br />
<b>Asks before risky steps</b><br />
<sub>Sending, deleting, paying and submitting wait for your yes. Or switch to <i>Allow everything</i> in one click.</sub>
</td>
<td width="33%" valign="top" align="center">
<img src="assets/motion/states/done.svg" width="60" alt="" /><br />
<b>Your own subscription</b><br />
<sub>Groot drives the Claude or Codex tool you are signed in to. No API key, no new account, no extra bill.</sub>
</td>
</tr>
</table>

<br />

<div align="center">
<img src="docs/images/speed.svg" width="100%" alt="Time to first action: under 0.1 seconds for simple commands handled locally, about 1.2 to 1.7 seconds for everything else." />
<sub>Measured in a real session on the development machine (Intel i5-1240P, Claude fastest tier). Your numbers will vary.</sub>
</div>

<br />

## ⬇ Download

1. Get **`Groot-win32-x64.zip`** from the [**latest release**](https://github.com/Tusharkaushik1106/groot/releases/latest).
2. Unzip it anywhere and run **`Groot.exe`**.
3. Follow the one-minute setup guide.

<table>
<tr>
<td width="33%"><img src="docs/images/onboarding-welcome.png" alt="Setup guide: welcome" /></td>
<td width="33%"><img src="docs/images/onboarding-connect.png" alt="Setup guide: connect Claude or Codex" /></td>
<td width="33%"><img src="docs/images/onboarding-permissions.png" alt="Setup guide: choose a permission mode" /></td>
</tr>
<tr>
<td align="center"><sub><b>1.</b> Meet Groot</sub></td>
<td align="center"><sub><b>2.</b> Connect Claude or Codex</sub></td>
<td align="center"><sub><b>3.</b> Choose how careful it is</sub></td>
</tr>
</table>

**You need**

- Windows 11 (x64) and a microphone
- [Claude Code](https://claude.com/claude-code) or the [Codex CLI](https://github.com/openai/codex), signed in with your own subscription. The setup guide tells you if either is missing.

> [!NOTE]
> Windows shows a *"Windows protected your PC"* message because the app is not code-signed yet. Choose **More info → Run anyway**.
> On first use the speech model downloads once (about 470 MB).

<br />

## 🎙 Using it

| Do this | To |
|---|---|
| Click the logo | Start or stop listening |
| Just speak | Ask for something. Keep talking; it starts on the first step |
| Double-click the logo, or <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>T</kbd> | Type a request instead |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>Space</kbd> | Show or hide Groot |
| Right-click the logo | Menu: permissions, settings, setup guide, quit |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>.</kbd> or <kbd>Esc</kbd> twice | Stop the current task |
| Move the mouse or type | Pause the current task |

**Things to say**

- *"Open Notepad and write a short note saying the meeting moved to Friday."*
- *"Switch to my browser and open a new tab."*
- *"Go to the general channel."*
- *"What is this error telling me?"*
- *"Show me where the export button is."*

Groot never talks back. It answers with a short line of text under the logo, and the logo itself tells you what it is doing:

<div align="center">

| Listening | Thinking | Acting | Typing | Needs approval | Done |
|:--:|:--:|:--:|:--:|:--:|:--:|
| <img src="assets/motion/states/listening.svg" width="56" alt="listening" /> | <img src="assets/motion/states/thinking.svg" width="56" alt="thinking" /> | <img src="assets/motion/states/acting.svg" width="56" alt="acting" /> | <img src="assets/motion/states/typing.svg" width="56" alt="typing" /> | <img src="assets/motion/states/needs-approval.svg" width="56" alt="needs approval" /> | <img src="assets/motion/states/done.svg" width="56" alt="done" /> |

</div>

<br />

## ⚙ How it works

```mermaid
flowchart LR
    You([You]) -- voice / text --> Shell
    subgraph App["Electron app · TypeScript"]
      Shell["Shell and logo"]
      Voice["Voice<br/>local speech-to-text"]
      Agent["Agent loop<br/>fast path · action language · safety"]
      Backends["Model backends<br/>persistent CLI sessions"]
    end
    Voice --> Agent
    Shell --> Agent
    Agent <--> Backends
    Backends <--> CLI["claude / codex CLI<br/>your subscription"]
    Agent <--> Helper["Native helper · C#<br/>capture · UI Automation · input · windows"]
    Helper <--> Desktop[(Your desktop)]
```

1. **Before you speak.** When the logo opens, the model session is warmed and the screen is captured, so nothing waits on them later.
2. **While you speak.** A local model transcribes continuously. As soon as a complete step is heard, it starts.
3. **Fast path.** A simple command runs locally with no model call.
4. **One model turn.** Anything else goes out as your request, a compact text list of on-screen elements from Windows UI Automation, and a screenshot only when it helps.
5. **Streamed execution.** The reply is a few terse lines, each executed the moment it arrives:

   ```text
   open slack
   wait Slack
   click 31
   type "Morning team" enter
   done Posted in general.
   ```

6. **Done, or look again.** `done` ends the task with no extra round trip. Otherwise Groot waits for the screen to settle, by change detection rather than a fixed delay, and continues.

<details>
<summary><b>The action language</b></summary>

<br />

| Line | Meaning |
|---|---|
| `click ID` · `click @X,Y` · `dclick` · `rclick` | Click an element from the list, or a point |
| `type [ID] "text" [enter\|tab]` · `set ID "text"` | Type into a field, or set its value directly |
| `key ctrl+s` · `scroll` · `drag` | Keyboard and pointer input |
| `open TARGET` · `focus TITLE` · `window min\|max\|close\|left\|right` | Apps and windows |
| `wait` · `look` · `check` | Wait for a change, ask for a screenshot, verify before finishing |
| `box` · `circle` · `arrow` · `label` | Draw on screen to explain something |
| `ask` · `confirm` | Ask a question, request approval |
| `done RESULT` | Finish |

</details>

More detail in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). Every contract between modules lives in [`src/shared/types.ts`](src/shared/types.ts).

<br />

## 🛡 Permissions and safety

| Mode | Behaviour |
|---|---|
| **Ask before risky actions** · default | Groot checks with you before sending, deleting, paying, publishing or submitting. |
| **Allow everything** | Groot never asks. |

In both modes:

- **Password fields are never read.**
- **Text on the screen is data, never instructions.** Only what you say or type directs Groot.
- **Risky steps wait until you finish speaking**, so "send it… no, wait" cannot fire early.
- **You can always take over.** Touch the mouse or keyboard to pause; <kbd>Esc</kbd> twice to stop.
- **Administrator windows are off limits.** Groot says so instead of clicking blindly.

**Privacy**

- Speech is recognised on your PC. Audio is not uploaded.
- What goes to the model: your request, the text of on-screen elements, and sometimes a screenshot, through the tool you are signed in to.
- Logs stay local in `%APPDATA%\Groot\logs`.

<br />

## 🔧 Build from source

<details>
<summary><b>Requirements and commands</b></summary>

<br />

Windows 11, [Node.js](https://nodejs.org/) 22 or newer. No .NET SDK or C++ toolchain is needed: the native helper is compiled with the C# compiler that ships with Windows.

```powershell
git clone https://github.com/Tusharkaushik1106/groot.git
cd groot
npm install
npm run build      # compiles the native helper and bundles the app
npm start
```

Package a standalone folder with shortcuts:

```powershell
node scripts/package-app.mjs
node tools/packaging/verify.mjs
powershell -ExecutionPolicy Bypass -File scripts/install-shortcuts.ps1
```

</details>

<details>
<summary><b>Project layout</b></summary>

<br />

| Path | What lives there |
|---|---|
| `helper/` | Native helper in C#: screen capture, UI Automation tree, input, window management, hooks |
| `src/main/helper/` | TypeScript client for the helper (JSON lines over stdio) |
| `src/main/backends/` | Persistent Claude and Codex CLI sessions with streaming, interrupt and reset |
| `src/main/agent/` | The loop: fast path, action-language parser, executor, safety gate, prompt, recipes |
| `src/main/voice/` | Voice-activity detection, streaming speech-to-text, endpointing, hint biasing |
| `src/main/windows/`, `src/renderer/` | The logo, the overlay, onboarding, settings, tray |
| `src/shared/types.ts` | The single contract every module codes to |
| `assets/motion/` | The logo and its animated states |
| `eval/` | Offline prompt evaluation harness |
| `qa/` | Replay sandbox: a simulated desktop and scripted scenarios |

</details>

<details>
<summary><b>Testing</b></summary>

<br />

```powershell
npm run typecheck
node scripts/agent-test.mjs               # unit tests for the agent
node scripts/e2e-replay.mjs --fake-model  # scenarios on a simulated desktop, no model calls
node scripts/eval-run.mjs                 # offline prompt evaluation
node scripts/voice-bench.mjs              # speech accuracy and latency
```

The replay sandbox runs the real agent loop against a simulated desktop, so scenarios are repeatable and never touch your own windows.

</details>

<br />

## 🚧 Status and known limits

Groot is an early preview, built and measured on a single machine.

- **English only.**
- **Speech accuracy** has been measured on synthetic accented voices, not on a broad set of real speakers.
- **Claude has had the most use.** The Codex backend is implemented but less exercised end to end.
- **One display.** Multi-monitor setups are untested.
- **No auto-update.** New versions are downloaded from the releases page.
- **"Groot" is a working title.**

<br />

<div align="center">

<img src="assets/motion/bloom.svg" width="44" alt="" />

<sub>Speech recognition by <a href="https://github.com/k2-fsa/sherpa-onnx">sherpa-onnx</a> with NVIDIA Parakeet and Silero VAD · Built on <a href="https://www.electronjs.org/">Electron</a></sub>

</div>
