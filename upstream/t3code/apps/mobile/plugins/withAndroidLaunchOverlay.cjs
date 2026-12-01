const { withMainActivity, withDangerousMod } = require("expo/config-plugins");

const path = require("node:path");
const { writeAndroidVectors } = require("./mobilelink-mark.cjs");

module.exports = function withAndroidLaunchOverlay(config) {
  config = withDangerousMod(config, ["android", (mod) => {
    writeAndroidVectors(path.join(mod.modRequest.platformProjectRoot, "app/src/main/res"));
    return mod;
  }]);
  return withMainActivity(config, (configWithActivity) => {
    const activity = configWithActivity.modResults;
    const show = "MobileLinkLaunchOverlay.show(this, R.drawable.splashscreen_logo, R.color.splashscreen_background)";
    const anchor = "    super.onCreate(null)";
    activity.contents = activity.contents.replace(
      "R.drawable.splashscreen_logo, R.drawable.mobilelink_launch_traces, R.color.splashscreen_background",
      "R.drawable.splashscreen_logo, R.color.splashscreen_background",
    );
    if (activity.contents.includes(show)) return configWithActivity;
    if (activity.language !== "kt" || !activity.contents.includes(anchor)) {
      throw new Error("withAndroidLaunchOverlay: expected Kotlin MainActivity.onCreate.");
    }
    activity.contents = activity.contents.replace(anchor, [
      anchor,
      `    expo.modules.t3nativecontrols.${show}`,
      "    SplashScreenManager.hide()",
    ].join("\n"));
    return configWithActivity;
  });
};
