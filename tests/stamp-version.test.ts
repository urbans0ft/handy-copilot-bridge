import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

const script = resolve(import.meta.dirname, "..", "scripts", "stamp-version.ts");

function stamp(t: TestContext, tag: string) {
  const directory = mkdtempSync(join(tmpdir(), "bridge-stamp-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const manifest = join(directory, "package.json");
  writeFileSync(manifest, JSON.stringify({ name: "stamped", version: "0.0.0" }));
  const { status } = spawnSync(process.execPath, [script, tag], { cwd: directory });
  return { status, version: (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version };
}

test("stamps the version of a release tag into package.json", (t) => {
  assert.deepEqual(stamp(t, "v1.2.0-rc.1"), { status: 0, version: "1.2.0-rc.1" });
});

test("rejects tags that are not v<semantic version> and changes nothing", (t) => {
  for (const tag of ["", "1.2.0", "v1.2", "v01.2.0", "v1.2.0-", "v1.2.0+build", "v1.2.0 & echo unsafe"]) {
    assert.deepEqual(stamp(t, tag), { status: 1, version: "0.0.0" }, tag);
  }
});
