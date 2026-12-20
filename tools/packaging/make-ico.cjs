// Builds a multi-size Windows .ico (PNG-compressed entries, Vista+) from a PNG or SVG.
// Fallback used by scripts/package-app.mjs only when assets/icon.ico does not exist.
//   electron.exe tools/packaging/make-ico.cjs <in.png|in.svg> <out.ico>
// Runs in Electron for its image scaler; never shows a window (SVG renders offscreen).
const { app, BrowserWindow, nativeImage } = require('electron');
const { readFileSync, writeFileSync } = require('node:fs');

const SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
const [input, output] = process.argv.slice(-2);

function ico(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngs.length, 4);
  const dir = Buffer.alloc(16 * pngs.length);
  let offset = 6 + dir.length;
  pngs.forEach(({ size, png }, i) => {
    const o = i * 16;
    dir.writeUInt8(size >= 256 ? 0 : size, o);
    dir.writeUInt8(size >= 256 ? 0 : size, o + 1);
    dir.writeUInt8(0, o + 2);
    dir.writeUInt8(0, o + 3);
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(png.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += png.length;
  });
  return Buffer.concat([header, dir, ...pngs.map((p) => p.png)]);
}

async function sourceImage() {
  if (!/\.svg$/i.test(input)) return nativeImage.createFromPath(input);
  const win = new BrowserWindow({ width: 512, height: 512, show: false, frame: false, transparent: true, webPreferences: { offscreen: true } });
  const svg = readFileSync(input, 'utf8');
  const html = `<html><body style="margin:0;background:transparent"><img style="width:512px;height:512px;display:block" src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}"></body></html>`;
  await win.loadURL(`data:text/html;base64,${Buffer.from(html).toString('base64')}`);
  await new Promise((r) => setTimeout(r, 150));
  const img = await win.webContents.capturePage({ x: 0, y: 0, width: 512, height: 512 });
  win.destroy();
  return img;
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  try {
    const src = await sourceImage();
    if (src.isEmpty()) throw new Error(`cannot read image ${input}`);
    const pngs = SIZES.map((size) => ({ size, png: src.resize({ width: size, height: size, quality: 'best' }).toPNG() }));
    writeFileSync(output, ico(pngs));
    console.log(`wrote ${output} (${SIZES.join(', ')} px)`);
    app.exit(0);
  } catch (err) {
    console.error(String(err && err.stack ? err.stack : err));
    app.exit(1);
  }
});
