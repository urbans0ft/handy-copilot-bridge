import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigError, initEnvFile, loadConfig } from "../src/config.ts";

const VALID_KEY = "k3Yz9QmT4vLx8RbN2cWd7HjF5sGa1PeU6oIt0ZyXwVu";

function issuesFor(env: Record<string, string>): readonly string[] {
  try {
    loadConfig({ BRIDGE_API_KEY: VALID_KEY, ...env });
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.issues;
  }
  return [];
}

test("loads a complete configuration", () => {
  const config = loadConfig({
    HOST: "localhost",
    PORT: "9000",
    COPILOT_CLI_PATH: process.execPath,
    BRIDGE_API_KEY: VALID_KEY,
    REQUEST_TIMEOUT_MS: "30000",
    MAX_CONCURRENT_REQUESTS: "2",
    LOG_LEVEL: "DEBUG",
  });
  const { maxBodyBytes, modelCacheTtlMs, ...core } = config;
  assert.deepEqual(core, {
    host: "localhost",
    port: 9000,
    copilotCliPath: process.execPath,
    apiKey: VALID_KEY,
    requestTimeoutMs: 30000,
    maxConcurrentRequests: 2,
    logLevel: "debug",
  });
  assert.ok(maxBodyBytes > 0 && modelCacheTtlMs > 0);
});

test("uses the documented address and deadline when only the key is set", () => {
  const config = loadConfig({ BRIDGE_API_KEY: VALID_KEY });
  assert.equal(`${config.host}:${config.port}`, "127.0.0.1:8081");
  assert.equal(config.requestTimeoutMs, 45_000);
  assert.equal(config.copilotCliPath, undefined);
});

test("requires a generated API key", () => {
  for (const key of ["", "replace-with-generated-secret", "short", "a".repeat(40), `${VALID_KEY} with space`]) {
    const issues = issuesFor({ BRIDGE_API_KEY: key });
    assert.equal(issues.length, 1, `key "${key}" should be rejected`);
    assert.match(issues[0] ?? "", /BRIDGE_API_KEY.*npm run generate-key/);
  }
});

test("refuses to listen on anything but loopback", () => {
  for (const host of ["0.0.0.0", "192.168.1.20", "::", "example.com"]) {
    assert.match(issuesFor({ HOST: host })[0] ?? "", /HOST must be a loopback address/, host);
  }
  for (const host of ["127.0.0.1", "127.0.0.2", "::1", "localhost"]) {
    assert.deepEqual(issuesFor({ HOST: host }), [], host);
  }
});

test("reports every invalid setting at once", () => {
  const issues = issuesFor({
    PORT: "80a",
    REQUEST_TIMEOUT_MS: "10",
    MAX_CONCURRENT_REQUESTS: "0",
    LOG_LEVEL: "verbose",
    COPILOT_CLI_PATH: join(tmpdir(), "no-such-copilot.exe"),
  });
  assert.deepEqual(
    issues.map((issue) => issue.split(" ")[0]),
    ["PORT", "COPILOT_CLI_PATH", "REQUEST_TIMEOUT_MS", "MAX_CONCURRENT_REQUESTS", "LOG_LEVEL"],
  );
});

test("init writes a usable key and never overwrites an existing file", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "bridge-config-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const example = join(directory, ".env.example");
  const target = join(directory, ".env");
  writeFileSync(example, "PORT=8081\nBRIDGE_API_KEY=replace-with-generated-secret\nLOG_LEVEL=info\n");

  initEnvFile(example, target);
  const written = readFileSync(target, "utf8");
  const key = /^BRIDGE_API_KEY=(.+)$/m.exec(written)?.[1];
  assert.equal(loadConfig({ BRIDGE_API_KEY: key }).apiKey, key);
  assert.match(written, /^PORT=8081$/m);

  assert.throws(() => initEnvFile(example, target), /EEXIST/);
  assert.equal(readFileSync(target, "utf8"), written);
});
