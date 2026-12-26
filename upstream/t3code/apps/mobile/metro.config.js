const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { getDefaultConfig } = require("expo/metro-config");
const { withUniwindConfig } = require("uniwind/metro");
const extraThemes = require("./generated-uniwind-theme-names.json");

/** @type {import("expo/metro-config").MetroConfig} */
const config = getDefaultConfig(__dirname);
const metroWorkers = Number.parseInt(process.env.MOBILELINK_METRO_WORKERS ?? "2", 10);
if (Number.isInteger(metroWorkers) && metroWorkers > 0) {
  config.maxWorkers = metroWorkers;
}
// Defer evaluating unused screens and native adapters until their first use.
// Keep the entry module eager so polyfills and app registration stay ordered.
// Workspace exports are ESM-only. Converting these imports into requires loses
// Metro's "import" export condition, for example for shared/themePalettes.
const packages = path.resolve(__dirname, "../../packages");
const esmOnly = fs.readdirSync(packages).flatMap((dir) => {
  const file = path.join(packages, dir, "package.json");
  if (!fs.existsSync(file)) return [];
  const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
  return Object.keys(pkg.exports ?? {}).map((key) => pkg.name + key.slice(1));
});
const defaultOptions = config.transformer.getTransformOptions;
config.transformer.getTransformOptions = async (entries, options, dependencies) => {
  const base = await defaultOptions(entries, options, dependencies);
  if (options.dev || options.platform !== "android") return base;
  return {
    ...base,
    transform: {
      ...base.transform,
      nonInlinedRequires: [
        "React", "react", "react/jsx-dev-runtime", "react/jsx-runtime", "react-compiler-runtime",
        "react-native", "react-native-reanimated", "react-native-gesture-handler", "expo",
        ...esmOnly,
      ],
      inlineRequires: { blockList: Object.fromEntries(entries.map((file) => [file, true])) },
    },
  };
};
const workspaceRoot = path.resolve(__dirname, "../..");
const generatedLicenseModuleRoot = path.join(__dirname, ".generated", "third-party-licenses");
const licenseGeneratorSource = path.join(
  workspaceRoot,
  "scripts",
  "lib",
  "third-party-licenses.ts",
);
const escapedWorkspaceRoot = workspaceRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

config.watchFolders = [...new Set([...(config.watchFolders ?? []), workspaceRoot])];
config.resolver = {
  ...config.resolver,
  blockList: [
    ...(Array.isArray(config.resolver?.blockList)
      ? config.resolver.blockList
      : config.resolver?.blockList
        ? [config.resolver.blockList]
        : []),
    new RegExp(`${escapedWorkspaceRoot}[/\\\\]\\.t3[/\\\\].*`),
  ],
  extraNodeModules: {
    ...config.resolver?.extraNodeModules,
    "@t3tools/mobile-third-party-licenses": generatedLicenseModuleRoot,
  },
};

async function writeFileIfChanged(filePath, contents) {
  try {
    if ((await fs.promises.readFile(filePath, "utf8")) === contents) return;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  await fs.promises.writeFile(filePath, contents, "utf8");
}

async function generateMobileThirdPartyLicenses() {
  await fs.promises.mkdir(generatedLicenseModuleRoot, { recursive: true });
  const generatorVersion = (await fs.promises.stat(licenseGeneratorSource)).mtimeMs;
  const { generateThirdPartyLicenseManifest } = await import(
    `${pathToFileURL(licenseGeneratorSource).href}?version=${String(generatorVersion)}`
  );
  const manifest = await generateThirdPartyLicenseManifest({
    configFile: path.join(workspaceRoot, "third-party-licenses.config.json"),
    packageManifests: [{ bundle: "mobile", path: path.join(__dirname, "package.json") }],
  });

  await Promise.all([
    writeFileIfChanged(
      path.join(generatedLicenseModuleRoot, "index.js"),
      `module.exports = ${JSON.stringify(manifest)};\n`,
    ),
    writeFileIfChanged(
      path.join(generatedLicenseModuleRoot, "package.json"),
      '{"main":"index.js"}\n',
    ),
  ]);
}

module.exports = generateMobileThirdPartyLicenses().then(
  () =>
    withUniwindConfig(config, {
      // Uniwind scans the entire CSS directory recursively, including linked native build trees.
      cssEntryFile: "./src/global.css",
      extraThemes,
      polyfills: { rem: 14 },
    }),
);
