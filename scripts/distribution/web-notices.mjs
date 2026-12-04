import { readFile, readdir, writeFile } from "node:fs/promises";

const read = (path) => readFile(path, "utf8");
const lock = JSON.parse(await read("package-lock.json"));
const sections = ["MobileLink incorporates work by the following projects and contributors."];
for (const [path, pkg] of Object.entries(lock.packages)) {
  if (!path || pkg.dev || pkg.optional) continue;
  const { name, version } = JSON.parse(await read(path + "/package.json"));
  if (version !== pkg.version) throw new Error(`Run npm ci to install ${name}@${pkg.version}`);
  sections.push(`${name} ${version}\n\n${await read(path + "/LICENSE")}`);
}
for (const path of ["web/vendor/T3-LICENSE", "web/vendor/markdown-it-LICENSE",
  ...(await readdir("licenses/web")).sort().map((name) => "licenses/web/" + name)]) {
  sections.push(path + "\n\n" + await read(path));
}
await writeFile("dist/THIRD-PARTY-NOTICES.txt", sections.join("\n\n--------------------\n\n"));
