// @ts-check
module.exports = {
  nativeModuleSourceType: "files",
  extraSources: [
    // Expo skips symlinks when hashing local modules.
    {
      type: "file",
      filePath: "../../native/apple-speech/AppleSpeechEngine.swift",
      reasons: ["appleSpeech"],
    },
  ],
};
