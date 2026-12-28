// Assembles the two portable Windows ZIPs: the built bridge with its production
// dependencies (which include the Copilot runtime), once without Node.js and
// once with the Node.js running this script. Run it through `npm run package`,
// which builds first.
import { execFileSync, execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const projectRoot = resolve(import.meta.dirname, "..");
const releaseDir = join(projectRoot, "release");

// Only these are copied, so local files such as .env can never end up in the ZIP.
const PROJECT_FILES = ["dist", "package.json", "package-lock.json", ".env.example", "start.cmd", "README.md", "LICENSE"];

function fail(message: string): never {
  console.error(`[ERROR] ${message}`);
  process.exit(1);
}

if (process.platform !== "win32" || process.arch !== "x64") {
  fail(`The portable ZIPs must be built on Windows x64, not on ${process.platform}-${process.arch}.`);
}
if (!existsSync(join(projectRoot, "dist", "index.js"))) {
  fail("dist\\index.js is missing. Use `npm run package`, which builds first.");
}
const nodeLicense = join(dirname(process.execPath), "LICENSE");
if (!existsSync(nodeLicense)) {
  fail(`${nodeLicense} is missing. Node.js may only be redistributed together with its license.`);
}

const { version } = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8")) as { version: string };
const name = `handy-copilot-bridge-${version}-win-x64`;
const stageDir = join(releaseDir, name);

function compress(zipName: string): void {
  console.log(`Compressing ${zipName}...`);
  const zipPath = join(releaseDir, zipName);
  rmSync(zipPath, { force: true });
  // The tar that ships with Windows writes ZIP files; a tar from Git on PATH would not.
  const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  execFileSync(tar, ["-a", "-c", "-f", zipPath, "-C", releaseDir, name], { stdio: "inherit" });
  console.log(`Created ${zipPath} (${Math.round(statSync(zipPath).size / 1024 / 1024)} MB)`);
}

rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });

for (const file of PROJECT_FILES) {
  cpSync(join(projectRoot, file), join(stageDir, file), { recursive: true });
}

console.log("Installing production dependencies...");
execSync("npm ci --omit=dev --no-audit --no-fund", { cwd: stageDir, stdio: "inherit" });
rmSync(join(stageDir, "package-lock.json"));
compress(`${name}-without-node.zip`);

console.log(`Bundling Node.js ${process.version}...`);
cpSync(process.execPath, join(stageDir, "node.exe"));
cpSync(nodeLicense, join(stageDir, "LICENSE-node.txt"));
compress(`${name}.zip`);
