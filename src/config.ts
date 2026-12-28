import { randomBytes } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { LOG_LEVELS, type LogLevel } from "./logger.ts";

export const API_KEY_PLACEHOLDER = "replace-with-generated-secret";
const MIN_API_KEY_LENGTH = 32;
const MIN_API_KEY_DISTINCT_CHARS = 10;

export interface Config {
  host: string;
  port: number;
  /** Undefined selects the runtime bundled with the Copilot SDK. */
  copilotCliPath: string | undefined;
  apiKey: string;
  requestTimeoutMs: number;
  maxConcurrentRequests: number;
  logLevel: LogLevel;
  maxBodyBytes: number;
  modelCacheTtlMs: number;
}

export class ConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `  - ${issue}`).join("\n")}`);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

export function generateApiKey(): string {
  return randomBytes(32).toString("base64url");
}

export function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase();
  if (value === "localhost") return true;
  if (isIP(value) === 4) return value.startsWith("127.");
  return value === "::1";
}

type Env = Record<string, string | undefined>;

function read(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function readInteger(
  env: Env,
  name: string,
  fallback: number,
  min: number,
  max: number,
  issues: string[],
): number {
  const raw = read(env, name);
  if (raw === undefined) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    issues.push(`${name} must be a whole number between ${min} and ${max} (got "${raw}").`);
    return fallback;
  }
  return value;
}

function validateApiKey(key: string | undefined, issues: string[]): string {
  const hint = "Generate one with `npm run generate-key` and set it as BRIDGE_API_KEY in .env.";
  if (key === undefined || key === API_KEY_PLACEHOLDER) {
    issues.push(`BRIDGE_API_KEY is required. ${hint}`);
    return "";
  }
  if (!/^[\x21-\x7e]+$/.test(key)) {
    issues.push(`BRIDGE_API_KEY must contain only printable ASCII characters without spaces. ${hint}`);
  } else if (key.length < MIN_API_KEY_LENGTH || new Set(key).size < MIN_API_KEY_DISTINCT_CHARS) {
    issues.push(
      `BRIDGE_API_KEY must be a randomly generated secret of at least ${MIN_API_KEY_LENGTH} characters. ${hint}`,
    );
  }
  return key;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Validates the environment and reports every problem at once. */
export function loadConfig(env: Env = process.env): Config {
  const issues: string[] = [];

  const host = read(env, "HOST") ?? "127.0.0.1";
  if (!isLoopbackHost(host)) {
    issues.push(
      `HOST must be a loopback address such as 127.0.0.1 (got "${host}"). The bridge must not be exposed to the network.`,
    );
  }

  const port = readInteger(env, "PORT", 8081, 1, 65535, issues);

  const copilotCliPath = read(env, "COPILOT_CLI_PATH");
  if (copilotCliPath !== undefined && !isFile(copilotCliPath)) {
    issues.push(
      `COPILOT_CLI_PATH does not point to a file ("${copilotCliPath}"). Correct the path, or remove the setting to use the runtime bundled with the Copilot SDK.`,
    );
  }

  const apiKey = validateApiKey(read(env, "BRIDGE_API_KEY"), issues);

  const requestTimeoutMs = readInteger(env, "REQUEST_TIMEOUT_MS", 45_000, 1_000, 600_000, issues);
  const maxConcurrentRequests = readInteger(env, "MAX_CONCURRENT_REQUESTS", 1, 1, 16, issues);
  const maxBodyBytes = readInteger(env, "MAX_BODY_BYTES", 1_048_576, 1_024, 16_777_216, issues);
  const modelCacheTtlMs = readInteger(env, "MODEL_CACHE_TTL_MS", 60_000, 0, 3_600_000, issues);

  const rawLogLevel = (read(env, "LOG_LEVEL") ?? "info").toLowerCase();
  const logLevel = LOG_LEVELS.find((level) => level === rawLogLevel);
  if (logLevel === undefined) {
    issues.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")} (got "${rawLogLevel}").`);
  }

  if (issues.length > 0) throw new ConfigError(issues);

  return {
    host,
    port,
    copilotCliPath,
    apiKey,
    requestTimeoutMs,
    maxConcurrentRequests,
    logLevel: logLevel ?? "info",
    maxBodyBytes,
    modelCacheTtlMs,
  };
}

/**
 * Creates a .env file from the example with a freshly generated API key.
 * Never overwrites an existing file.
 */
export function initEnvFile(examplePath: string, targetPath: string): void {
  const template = readFileSync(examplePath, "utf8");
  if (!/^BRIDGE_API_KEY=.*$/m.test(template)) {
    throw new Error(`${examplePath} does not contain a BRIDGE_API_KEY line.`);
  }
  const content = template.replace(/^BRIDGE_API_KEY=.*$/m, `BRIDGE_API_KEY=${generateApiKey()}`);
  writeFileSync(targetPath, content, { encoding: "utf8", flag: "wx" });
}
