const { CodeGenerator, withAppBuildGradle } = require("expo/config-plugins");
const { defaultLocale, locales } = require("../gt.config.json");

// Keep regional translations of Android's own dialogs for the supported app languages.
const nativeLocales = [
  defaultLocale, ...locales,
  "en-rAU", "en-rCA", "en-rGB", "en-rIN", "zh-rCN", "zh-rHK", "zh-rTW",
];

module.exports = function withAndroidResourceLocales(config) {
  return withAppBuildGradle(config, (nextConfig) => {
    nextConfig.modResults.contents = CodeGenerator.mergeContents({
      src: nextConfig.modResults.contents,
      tag: "mobilelink-resource-locales",
      anchor: /^\s*androidResources \{/m,
      offset: 1,
      comment: "//",
      newSrc: `        localeFilters.addAll(${JSON.stringify(nativeLocales)})`,
    }).contents;
    return nextConfig;
  });
};
