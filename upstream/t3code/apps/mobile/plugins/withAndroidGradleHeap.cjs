const { withGradleProperties } = require("expo/config-plugins");

// Expo's 2GB heap exhausts memory during :app:mergeExtDexDebug and release R8.
// 16GB 构建机上 4G Gradle + 4G Kotlin daemon 会把系统压进 swap，所以两者分别限额。
const PROPERTIES = {
  "org.gradle.jvmargs": "-Xmx3072m -XX:MaxMetaspaceSize=768m",
  "kotlin.daemon.jvmargs": "-Xmx2048m -XX:MaxMetaspaceSize=512m",
  "org.gradle.workers.max": "3",
  "org.gradle.daemon.idletimeout": "1800000",
};

module.exports = function withAndroidGradleHeap(config) {
  return withGradleProperties(config, (nextConfig) => {
    let properties = nextConfig.modResults;
    for (const [key, value] of Object.entries(PROPERTIES)) {
      properties = properties.filter(
        (item) => !(item.type === "property" && item.key === key),
      );
      properties.push({ type: "property", key, value });
    }
    nextConfig.modResults = properties;
    return nextConfig;
  });
};
