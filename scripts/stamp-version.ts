// Writes the version of a release tag such as v1.2.0-rc.1 into package.json and
// package-lock.json of the current directory. Used by the GitHub and GitLab
// release pipelines; the change is never committed.
import { execSync } from "node:child_process";

const tag = process.argv[2] ?? "";
const version = tag.slice(1);

// Semantic version without build metadata, which npm would drop.
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-(0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(\.(0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?$/;

if (!tag.startsWith("v") || !SEMVER.test(version)) {
  console.error(`[ERROR] Tag "${tag}" is not v<semantic version>.`);
  process.exit(1);
}
execSync(`npm version ${version} --no-git-tag-version --allow-same-version`, { stdio: "inherit" });
