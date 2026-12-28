import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ConfigError, generateApiKey, initEnvFile, loadConfig, type Config } from "./config.ts";
import { CopilotService, createSdkClient, listBridgeSessionIds } from "./copilot.ts";
import { createLogger } from "./logger.ts";
import { createBridgeServer, SERVICE_NAME } from "./server.ts";

const projectRoot = resolve(import.meta.dirname, "..");
const envPath = join(projectRoot, ".env");
const envExamplePath = join(projectRoot, ".env.example");

const EXIT_FAILURE = 1;
const EXIT_ALREADY_RUNNING = 2;

function packageVersion(): string {
  const manifest = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8")) as { version?: string };
  return manifest.version ?? "0.0.0";
}

function initEnvironmentFile(): void {
  if (existsSync(envPath)) {
    console.log(`${envPath} already exists and was left unchanged.`);
    return;
  }
  initEnvFile(envExamplePath, envPath);
  console.log(`Created ${envPath} with a newly generated BRIDGE_API_KEY.`);
  console.log("Enter that key as the API key of the custom provider in Handy.");
}

async function isBridgeAlreadyRunning(config: Config): Promise<boolean> {
  try {
    const host = config.host.includes(":") ? `[${config.host}]` : config.host;
    const response = await fetch(`http://${host}:${config.port}/health`, { signal: AbortSignal.timeout(2_000) });
    const body = (await response.json()) as { service?: unknown };
    return body.service === SERVICE_NAME;
  } catch {
    return false;
  }
}

async function run(): Promise<void> {
  // Variables already present in the environment take precedence over the file.
  if (existsSync(envPath)) process.loadEnvFile(envPath);

  let config: Config;
  try {
    config = loadConfig();
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    console.error(`\nSettings are read from ${envPath} and from environment variables. See .env.example.`);
    process.exitCode = EXIT_FAILURE;
    return;
  }

  const logger = createLogger(config.logLevel);
  const version = packageVersion();
  logger.info(`${SERVICE_NAME} ${version} starting`, { node: process.version, pid: process.pid });
  logger.info("Copilot CLI", { path: config.copilotCliPath ?? "bundled with the Copilot SDK" });

  // An empty directory, so sessions never see a project, repository, or instruction files.
  const workingDirectory = join(tmpdir(), SERVICE_NAME, "workspace");
  mkdirSync(workingDirectory, { recursive: true });
  const copilotHome = process.env.COPILOT_HOME?.trim() || join(homedir(), ".copilot");

  const copilot = new CopilotService({
    logger,
    clientFactory: () => createSdkClient({
      cliPath: config.copilotCliPath,
      workingDirectory,
      version,
      ...(process.stdin.isTTY && process.stdout.isTTY && config.copilotCliPath === undefined
        ? {
          showDeviceCode: (url: string, code: string) => {
            console.log(`\nSign in to GitHub: open ${url} and enter the one-time code ${code}.`);
            console.log("Leave this window open while you approve access, or press Ctrl+C to cancel.\n");
          },
        }
        : {}),
    }),
    workingDirectory,
    requestTimeoutMs: config.requestTimeoutMs,
    modelCacheTtlMs: config.modelCacheTtlMs,
    listOrphanedSessionIds: () => listBridgeSessionIds(copilotHome),
  });
  const server = createBridgeServer({ config, copilot, logger });

  // Binding first makes the port the single-instance lock: a second bridge
  // stops here, before it could start a runtime or touch session state.
  try {
    await server.listen();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    if (await isBridgeAlreadyRunning(config)) {
      logger.error(`${SERVICE_NAME} is already running on ${config.host}:${config.port}. This instance will exit.`);
      process.exitCode = EXIT_ALREADY_RUNNING;
    } else {
      logger.error(
        `Port ${config.port} on ${config.host} is in use by another application. Stop it or set a different PORT in .env.`,
      );
      process.exitCode = EXIT_FAILURE;
    }
    return;
  }
  logger.info(`Server listening on ${config.host}:${config.port}`);

  let shuttingDown = false;
  const shutdown = async (reason: string, exitCode: number): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutting down", { reason });
    const watchdog = setTimeout(() => {
      logger.error("Shutdown did not finish in time; exiting");
      process.exit(EXIT_FAILURE);
    }, 20_000);
    await server.close();
    await copilot.stop();
    clearTimeout(watchdog);
    logger.info("Stopped");
    process.exitCode = exitCode;
    // Nothing should keep the process alive now; this only fires if something does.
    setTimeout(() => process.exit(exitCode), 1_000).unref();
  };

  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] as const) {
    process.on(signal, () => void shutdown(signal, 0));
  }
  const onFatal = (error: unknown) => {
    logger.error("Unexpected error", { error: error instanceof Error ? error.name : typeof error });
    void shutdown("unexpected error", EXIT_FAILURE);
  };
  process.on("uncaughtException", onFatal);
  process.on("unhandledRejection", onFatal);

  await copilot.start();
  if (copilot.state === "ready") {
    logger.info(`Ready. Handy base URL: http://${config.host}:${config.port}/v1`);
  }
}

const command = process.argv[2];
if (command === undefined) {
  await run();
} else if (command === "init") {
  initEnvironmentFile();
} else if (command === "generate-key") {
  console.log(generateApiKey());
} else {
  console.error(`Unknown command "${command}". Usage: ${SERVICE_NAME} [init | generate-key]`);
  process.exitCode = EXIT_FAILURE;
}
