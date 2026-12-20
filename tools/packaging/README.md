# Packaging Groot for Windows

One command turns the repo into a normal Windows app folder:

```
node scripts/package-app.mjs
```

It runs `npm run build:helper` and `npm run build:app` (in parallel), then assembles
`out/Groot-win32-x64/` and prints its size. Then, once per machine, add the shortcuts:

```
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-shortcuts.ps1
```

Run Groot from the Start menu ("Groot"), the Desktop shortcut, or `out\Groot-win32-x64\Groot.exe`.

## Output layout

```
out/Groot-win32-x64/
  Groot.exe                     Electron runtime, renamed; Groot icon + version info (rcedit)
  *.dll, *.pak, *.bin, icudtl.dat, LICENSE, LICENSES.chromium.html
  locales/en-US.pak             other Electron locales are stripped
  resources/
    groot-helper.exe            native helper (app looks for process.resourcesPath/groot-helper.exe)
    app/                        the app, unpacked (no asar)
      package.json              minimal: name, productName, version, main, dependencies
      dist/                     built bundles (no *.map unless --sourcemaps)
      node_modules/             production dependencies only, same layout as the repo's node_modules
    models/                     only with --with-models
out/.cache/                     branded Groot.exe and generated icon, reused by later runs
```

Size (Electron 45.8.2, sherpa-onnx-node 2.0.4): about 334 MB. Electron runtime 309 MB (Groot.exe alone
is 251 MB), node_modules 23.5 MB (mostly onnxruntime), dist 0.4 MB, helper 0.1 MB.

What gets left out: devDependencies, everything not reachable from `dependencies` in the root
`package.json`, optional dependencies for other platforms (packages whose `os`/`cpu` do not match
win32/x64, plus `prebuilds/<other-platform>` folders), `.so`/`.dylib`, typings, markdown, C/C++ sources,
test/example/docs folders, source maps, Electron locales other than en-US, and `default_app.asar`.

Production dependencies are found from `package.json` → `dependencies`, and then each package's own
`dependencies`, `optionalDependencies` and installed peers. A new dependency the voice owner adds is
picked up on the next run. Nothing is hard-coded.

## Flags

| Flag | Effect |
|---|---|
| `--skip-build` | use the existing `build/` and `dist/` |
| `--sourcemaps` | keep `*.map` files |
| `--with-models <dir>` | copy a pre-downloaded model directory (e.g. `%APPDATA%\Groot\models`) into `resources/models`. The app downloads models into its user-data folder on first run and does not read this folder today. The voice module may use `process.resourcesPath/models` as a read-only seed. Without the flag, an earlier copy is removed. |
| `--asar` | pack the app into `resources/app.asar`, with `*.node`/`*.dll`/`*.exe` in `app.asar.unpacked` (not the default, see below) |
| `--stop` | if the packaged Groot from this output folder is running, stop it first. Only processes whose executable is inside that folder are touched. Without the flag, the script prints the PIDs and exits with code 2. |
| `--out <dir>` | parent output folder (default `out/`) |

## Reruns are cheap and give the same result

The output folder is synced in place. Files that have not changed (same size and mtime) are skipped,
changed ones are rewritten, and stale ones are deleted, so the folder always matches the latest inputs
and flags. A rerun with no changes takes about 1 s, or about 4 s with both builds. `Groot.exe` is only
rebranded when the Electron version, the icon, the product name or the version changes.

After `Groot.exe` is rewritten, its first start takes about 10 s while antivirus scans the 251 MB exe.
The script pays this cost itself, with a windowless warm-up start (`ELECTRON_RUN_AS_NODE`), so the
user's first launch stays fast.

## asar or unpacked: unpacked

Measured with `tools/packaging/verify.mjs`, 9 windowless runs per layout, twice, medians in ms:

| | unpacked | asar (+unpacked natives) |
|---|---|---|
| process start → main script | 129 / 129 | 135 / 129 |
| process start → `app.whenReady()` | 194 / 201 | 197 / 198 |
| `require` of production deps | 35 / 32 | 20 / 26 |
| read + compile `dist/main.js` (289 KB) | 16 / 15 | 15 / 15 |

There is no measurable difference: the app is about 30 files and one bundle, so asar has nothing to
save. Unpacked wins on everything else:
- no asar edge cases for the voice `utilityProcess`, workers or native DLL loading
- no repack on every build
- the in-place sync rewrites only the files that changed, so antivirus rescans less

Use `--asar` if that ever changes.

## Verify a package

```
node tools/packaging/verify.mjs            # windowless checks
node tools/packaging/verify.mjs --launch   # also starts the real app twice, under 10 s each
```

It checks:
- the layout, the helper location, and that only en-US locales are left
- the version strings on `Groot.exe`, and that every image of `assets/icon.ico` is embedded in it
- `require()` of each production dependency from the packaged exe in run-as-node mode
- a helper `ping`
- a main-process probe that measures cold start. It runs in a hard-linked twin of the package with the
  app entry swapped for a probe: same exe, same app tree.

With `--launch` it also starts the real app twice:
- GROOT_MOCK mode with a self-quit, to check a clean quit
- normal mode until "voice ready", then a forced stop

Both launches must leave no process behind.

## Shortcuts: `scripts/install-shortcuts.ps1`

| Command | Effect |
|---|---|
| (no switch) | create or update the Start-menu "Groot" shortcut and the Desktop shortcut |
| `-NoDesktop` | Start menu only (removes the Desktop shortcut) |
| `-Startup` / `-NoStartup` | add or remove `Groot.lnk` in the user's Startup folder, and change nothing else |
| `-Uninstall` | remove all three |
| `-Show` | print the target, working dir, icon and AppUserModelID of each shortcut |

The folders come from `[Environment]::GetFolderPath(...)`, so a OneDrive-redirected Desktop works.
Shortcuts get the app's AppUserModelID, read from the packaged bundle (`app.groot.desktop` today), so
taskbar pins and notifications group under one icon. The app also has its own "launch at login"
setting (`app.setLoginItemSettings`, the registry Run key). Use one or the other. If both are on, the
single-instance lock makes the second start a no-op.

## Updating

- After code changes, rerun `node scripts/package-app.mjs`. If Groot is running, quit it first or add `--stop`.
  The shortcuts point at a fixed path and do not need to be recreated.
- New Electron version (root `npm install`): rerun. The runtime is copied from `node_modules/electron/dist`.
- New icon in `assets/icon.ico`: rerun. If only `assets/icon.png` or `mark.svg` exists, a multi-size .ico
  is generated into `out/.cache/icon.ico` (`make-ico.cjs`, run in Electron, no window).
- Tools: `tools/packaging/package.json` pins `rcedit` and `@electron/asar`. They install only into
  `tools/packaging/node_modules`, automatically on first use (`npm ci --ignore-scripts`). The npm
  `rcedit` package is marked deprecated, so the script checks the SHA-256 of `rcedit-x64.exe` (v2.0.0,
  identical to the binary on the electron/rcedit GitHub release) and refuses to run anything else. To
  upgrade rcedit, update `RCEDIT_SHA256` in `scripts/package-app.mjs`.
