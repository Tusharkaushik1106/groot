/**
 * IPC channels private to the shell/UI (main <-> orb/overlay/settings preloads).
 * The cross-module channels live in src/shared/types.ts (IPC); these are the
 * extra ones only the UI needs.
 */
export const UI = {
  // orb (renderer dir "bar")
  barGetState: 'ui:bar:getState', // invoke () => BarState
  barGetSettings: 'ui:bar:getSettings', // invoke () => Settings
  barLevel: 'ui:bar:level', // main -> orb (mic level 0..1)
  barLayout: 'ui:bar:layout', // main -> orb (OrbLayout)
  barOpenTyper: 'ui:bar:openTyper', // main -> orb: slide out the text input (it then asks for focus)
  barRequestFocus: 'ui:bar:requestFocus', // orb -> main: the text input needs keyboard focus
  barReleaseFocus: 'ui:bar:releaseFocus', // orb -> main: give keyboard focus back to the previous app
  barInteractive: 'ui:bar:interactive', // orb -> main (boolean): pointer is over the orb / caption, stop passing clicks through
  barOrbClick: 'ui:bar:orbClick', // orb -> main: single click on the orb
  barMenu: 'ui:bar:menu', // orb -> main: right-click on the orb
  barEscape: 'ui:bar:escape', // orb -> main: Esc pressed while focused and a task runs (twice in 1 s = stop)
  barDismiss: 'ui:bar:dismiss', // orb -> main: user dismissed a shell-level notice
  barMotion: 'ui:bar:motion', // invoke () => MotionSet (all artwork, preloaded once at startup)
  barSpeaking: 'ui:bar:speaking', // main -> orb (boolean): Groot is reading a reply aloud
  barPlay: 'ui:bar:play', // main -> orb ('appear' | 'disappear')
  barVisual: 'ui:bar:visual', // orb -> main (state name): the artwork just changed (dev snapshots)
  // overlay
  overlayGeometry: 'ui:overlay:geometry', // main -> overlay (OverlayGeometry)
  overlayEmpty: 'ui:overlay:empty', // overlay -> main (empty: boolean)
  // settings
  settingsTestHotkey: 'ui:settings:testHotkey', // invoke (accelerator) => { ok, reason? }
  settingsCapture: 'ui:settings:capture', // (capturing: boolean) suspend global hotkeys while capturing a combo
  settingsOpenLogs: 'ui:settings:openLogs',
  settingsClearRecipes: 'ui:settings:clearRecipes', // invoke () => { ok: boolean; reason?: string }
} as const;

/** Horizontal centre of the logo inside the orb window, in CSS px (the window is clamped to the work area, so near a screen edge the logo is not centred in it). */
export interface OrbLayout {
  orbX: number;
}

/** The user's motion set (assets/motion): manifest plus every SVG as text, so a state change never waits on I/O. */
export interface MotionSet {
  manifest: {
    canvasPx: number;
    logoBoxPx: number;
    static: string;
    states: Record<string, { file: string; durationMs: number; mode: 'loop' | 'once' | 'static'; next?: string }>;
  };
  /** state name -> SVG text */
  svgs: Record<string, string>;
  /** bloom.svg text (reduced motion / static) */
  bloom: string;
}

/** Sent to each overlay window so it can map physical virtual-screen px to its own canvas. */
export interface OverlayGeometry {
  /** The display this overlay covers, in physical px (virtual-screen space). */
  phys: { x: number; y: number; w: number; h: number };
  /** Display scale factor (1.25 at 125 %). */
  scale: number;
}

/** Stop hotkey that works while another app has focus (registered only while a task runs). */
export const STOP_HOTKEY = 'Control+Alt+.';
/** Opens the one-line text input next to the orb. Not user-configurable (Settings has no field for it). */
export const TYPE_HOTKEY = 'Control+Alt+T';
