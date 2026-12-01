// Regenerate the PNG fallbacks required by Expo and the checked-in Apple assets.
const fs = require("node:fs/promises");
const path = require("node:path");
const { createRequire } = require("node:module");
const { launchScene } = require("../plugins/mobilelink-mark.cjs");
const sharp = createRequire(path.resolve(__dirname, "../../../scripts/package.json"))("sharp");

async function main() {
  const app = path.resolve(__dirname, "..");
  const assets = path.join(app, "assets/mobilelink");
  const ios = path.join(app, "ios/T3CodeDev");
  const source = await fs.readFile(path.join(assets, "mark.svg"), "utf8");
  const layer = source.replace(/<path id="tile"[^>]*\/>/, "");
  const paddedLayer = layer.replace('viewBox="0 0 64 64"', 'viewBox="-6 -6 76 76"');
  const opaque = source.replace(/<path id="tile"([^>]+)\/>/, '<rect width="64" height="64" fill="#FFFFFF"/>');
  async function png(svg, size, file) {
    await sharp(Buffer.from(svg), { density: 72 * size / 64 }).resize(size, size).png().toFile(file);
  }
  await png(opaque, 1024, path.join(assets, "icon.png"));
  await png(paddedLayer, 1024, path.join(assets, "foreground.png"));
  await png(paddedLayer.replace(/stroke="#191919"/g, 'stroke="#FFFFFF"'), 1024, path.join(assets, "monochrome.png"));
  await png(launchScene(false), 900, path.join(assets, "splash.png"));
  await png(launchScene(true), 900, path.join(assets, "splash-dark.png"));
  await png(source, 128, path.resolve(app, "../../../../docs/showcase/icon.png"));
  await png(opaque, 1024, path.join(ios, "app-icon.icon/Assets/mobilelink.png"));
  const splashSet = path.join(ios, "Images.xcassets/SplashScreenLogo.imageset");
  for (const scale of [1, 2, 3]) {
    const suffix = scale === 1 ? "" : `@${scale}x`;
    for (const prefix of ["image", "dark_image"]) {
      await png(launchScene(prefix === "dark_image"), 300 * scale, path.join(splashSet, prefix + suffix + ".png"));
    }
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
