const fs = require("node:fs");
const path = require("node:path");
const { withDangerousMod } = require("expo/config-plugins");

// Expo prebuild --clean replaces ios/.xcode.env with the template.
const hook = `if [ "\${CONFIGURATION:-}" = Release ] && [ -f "$SRCROOT/../scripts/ios-bundle-env.sh" ]; then
  . "$SRCROOT/../scripts/ios-bundle-env.sh"
fi`;

module.exports = function withIosBundleEnvironment(config) {
  return withDangerousMod(config, [
    "ios",
    (nextConfig) => {
      const file = path.join(nextConfig.modRequest.platformProjectRoot, ".xcode.env");
      if (!fs.readFileSync(file, "utf8").includes(hook)) {
        fs.appendFileSync(file, `\n${hook}\n`);
      }
      return nextConfig;
    },
  ]);
};
