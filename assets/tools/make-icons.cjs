// Rasterises the user's Groot mark (assets/motion/bloom.svg) into the app and tray icons.
// Run from the repo root:  npx electron assets/tools/make-icons.cjs [--preview <dir>]
// Writes assets/icon.png (256), assets/icon.ico (16-256), assets/tray.ico (16-64), assets/tray.png (32).
const { app, BrowserWindow } = require('electron');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const out = join(__dirname, '..');
const previewDir = process.argv.includes('--preview') ? process.argv[process.argv.indexOf('--preview') + 1] : null;

// The motion SVGs carry 9 px of motion space around the 56 px logo box (viewBox -200 -200 1654 1654).
// For icons use the tight box, as the motion README says.
const bloom = readFileSync(join(out, 'motion', 'bloom.svg'), 'utf8')
  .replace('viewBox="-200 -200 1654 1654"', 'viewBox="0 0 1254 1254"')
  .replace(/<title>[^<]*<\/title>/, '');
// 16 / 20 px: the outline stroke (20 units = ~0.25 px) vanishes and the petals blur together,
// so those sizes get a heavier dark outline to keep the three-petal silhouette readable.
const smallBloom = bloom.replace('stroke-opacity=".65" stroke-width="20"', 'stroke-opacity=".9" stroke-width="64"');

function ico(pngs) {
  const n = pngs.length;
  const head = Buffer.alloc(6 + 16 * n);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(n, 4);
  let offset = head.length;
  pngs.forEach(({ size, buf }, i) => {
    const o = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, o);
    head.writeUInt8(size >= 256 ? 0 : size, o + 1);
    head.writeUInt8(0, o + 2);
    head.writeUInt8(0, o + 3);
    head.writeUInt16LE(1, o + 4);
    head.writeUInt16LE(32, o + 6);
    head.writeUInt32LE(buf.length, o + 8);
    head.writeUInt32LE(offset, o + 12);
    offset += buf.length;
  });
  return Buffer.concat([head, ...pngs.map((p) => p.buf)]);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  await win.loadURL('data:text/html,<canvas></canvas>');
  async function raster(svg, size, bg) {
    const url = await win.webContents.executeJavaScript(`(async () => {
      const img = new Image();
      img.src = 'data:image/svg+xml;base64,' + ${JSON.stringify(Buffer.from(svg).toString('base64'))};
      await img.decode();
      const c = document.createElement('canvas');
      c.width = c.height = ${size};
      const x = c.getContext('2d');
      ${bg ? `x.fillStyle = ${JSON.stringify(bg)}; x.fillRect(0, 0, ${size}, ${size});` : ''}
      x.imageSmoothingQuality = 'high';
      x.drawImage(img, 0, 0, ${size}, ${size});
      return c.toDataURL('image/png');
    })()`);
    return { size, buf: Buffer.from(url.split(',')[1], 'base64') };
  }
  const pick = (s) => (s <= 20 ? smallBloom : bloom);
  const appPngs = [];
  for (const s of [16, 20, 24, 32, 40, 48, 64, 128, 256]) appPngs.push(await raster(pick(s), s));
  const trayPngs = [];
  for (const s of [16, 20, 24, 32, 40, 48, 64]) trayPngs.push(await raster(pick(s), s));
  writeFileSync(join(out, 'icon.ico'), ico(appPngs));
  writeFileSync(join(out, 'icon.png'), appPngs[appPngs.length - 1].buf);
  writeFileSync(join(out, 'tray.ico'), ico(trayPngs));
  writeFileSync(join(out, 'tray.png'), trayPngs.find((p) => p.size === 32).buf);
  if (previewDir) {
    // enlarged nearest-neighbour previews of the small sizes on light and dark taskbars
    for (const [name, bg] of [['dark', '#202020'], ['light', '#F3F3F3']]) {
      for (const s of [16, 20]) {
        for (const [tag, svg] of [['plain', bloom], ['heavy', smallBloom]]) {
          const small = await raster(svg, s, bg);
          const big = await win.webContents.executeJavaScript(`(async () => {
            const img = new Image(); img.src = 'data:image/png;base64,${small.buf.toString('base64')}'; await img.decode();
            const c = document.createElement('canvas'); c.width = c.height = ${s * 8};
            const x = c.getContext('2d'); x.imageSmoothingEnabled = false; x.drawImage(img, 0, 0, ${s * 8}, ${s * 8});
            return c.toDataURL('image/png'); })()`);
          writeFileSync(join(previewDir, `tray-${s}-${name}-${tag}.png`), Buffer.from(big.split(',')[1], 'base64'));
        }
      }
    }
  }
  console.log('icons written to', out);
  app.quit();
});
