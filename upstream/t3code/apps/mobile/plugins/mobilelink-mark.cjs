const fs = require("node:fs");
const path = require("node:path");

const svg = fs.readFileSync(path.join(__dirname, "../assets/mobilelink/mark.svg"), "utf8");
const attribute = (tag, name) => tag.match(new RegExp(`\\s${name}="([^"]+)"`))[1];
const tile = svg.match(/<path id="tile"[^>]+/)[0];
const devices = svg.match(/<path id="devices"[^>]+/)[0];
const paper = attribute(tile, "fill");
const tilePath = attribute(tile, "d");
const devicePath = attribute(devices, "d");
const ink = attribute(devices, "stroke");
const stroke = attribute(devices, "stroke-width");

// The splash uses Android's 288dp canvas. Only the central 88dp is painted.
function vector(size, fraction, background, color = ink) {
  const inset = (64 - 64 * fraction) / 2;
  return `<vector xmlns:android="http://schemas.android.com/apk/res/android" android:width="${size}dp" android:height="${size}dp" android:viewportWidth="64" android:viewportHeight="64">
  <group android:translateX="${inset}" android:translateY="${inset}" android:scaleX="${fraction}" android:scaleY="${fraction}">
    ${background ? `<path android:fillColor="${paper}" android:pathData="${tilePath}"/>` : ""}
    <path android:strokeColor="${color}" android:strokeWidth="${stroke}" android:strokeLineCap="butt" android:strokeLineJoin="round" android:pathData="${devicePath}"/>
  </group>
</vector>\n`;
}

function launchScene(dark) {
  const color = dark ? "#FFFFFF" : ink;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 300 300">
    <g transform="translate(100 100) scale(1.5625)"><path d="${devicePath}" fill="none" stroke="${color}" stroke-width="${stroke}" stroke-linejoin="round"/></g>
    <text x="150" y="220" text-anchor="middle" font-family="Helvetica Neue,Arial,sans-serif" font-size="23" font-weight="600" letter-spacing="-0.7" fill="${color}">MobileLink</text>
  </svg>`;
}

function writeAndroidVectors(res) {
  const outputs = {
    "drawable-anydpi/splashscreen_logo": vector(288, 100 / 288, false),
    "drawable-night-anydpi/splashscreen_logo": vector(288, 100 / 288, false, "#FFFFFF"),
    "mipmap-anydpi/ic_launcher": vector(48, 1, true),
    "mipmap-anydpi/ic_launcher_round": vector(48, 1, true),
    "mipmap-anydpi/ic_launcher_foreground": vector(108, 0.85, false),
    "mipmap-anydpi/ic_launcher_monochrome": vector(108, 0.85, false, "#FFFFFF"),
    "mipmap-anydpi/shortcut_icon_foreground": vector(108, 0.85, false),
    "drawable-anydpi/notification_icon": vector(24, 1, false, "#FFFFFF"),
  };
  for (const [name, content] of Object.entries(outputs)) {
    const file = path.join(res, name + ".xml");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}
module.exports = {
  writeAndroidVectors,
  launchScene,
  markPaths: {
    tile: { d: tilePath, fill: paper },
    devices: { d: devicePath, stroke: ink, strokeWidth: Number(stroke) },
  },
};
