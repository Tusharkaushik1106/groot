import { Menu, Tray, nativeImage, type MenuItemConstructorOptions } from 'electron';
import type { Settings } from '../../shared/types';

export type Permission = 'risky' | 'never';

/** The two permission choices offered in the UI. A stored 'always' reads as the first one. */
export function permissionOf(review: Settings['review']): Permission {
  return review === 'never' ? 'never' : 'risky';
}

/** "Permissions" heading + two radio items, shared by the tray menu and the orb's right-click menu. */
export function permissionMenuItems(review: Settings['review'], pick: (p: Permission) => void): MenuItemConstructorOptions[] {
  const current = permissionOf(review);
  return [
    { label: 'Permissions', enabled: false },
    { label: 'Ask before risky actions', type: 'radio', checked: current === 'risky', click: () => pick('risky') },
    { label: 'Allow everything', type: 'radio', checked: current === 'never', click: () => pick('never') },
  ];
}

export interface TrayHandlers {
  toggle(): void;
  show(): void;
  type(): void;
  stop(): void;
  clear(): void;
  settings(): void;
  guide(): void;
  quit(): void;
  review(): Settings['review'];
  setPermission(p: Permission): void;
}

export interface GrootTray {
  /** Rebuild the menu (call when settings change so the radio items show the current choice). */
  refresh(): void;
  destroy(): void;
}

export function createTray(iconPath: string, h: TrayHandlers): GrootTray {
  const img = nativeImage.createFromPath(iconPath);
  const tray = new Tray(img);
  tray.setToolTip('Groot');
  const refresh = () =>
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Show Groot', click: h.show },
        { label: 'Type a request', click: h.type },
        { label: 'Stop', click: h.stop },
        { label: 'Clear drawings', click: h.clear },
        { type: 'separator' },
        ...permissionMenuItems(h.review(), h.setPermission),
        { type: 'separator' },
        { label: 'Settings', click: h.settings },
        { label: 'Setup guide…', click: h.guide },
        { type: 'separator' },
        { label: 'Quit Groot', click: h.quit },
      ]),
    );
  refresh();
  tray.on('click', h.toggle);
  return { refresh, destroy: () => tray.destroy() };
}
