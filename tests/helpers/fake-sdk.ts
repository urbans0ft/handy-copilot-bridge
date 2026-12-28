import type { CreateSessionOptions, SessionEvent } from "@microsoft/copilot-sdk";
import {
  CopilotService,
  type CopilotServiceOptions,
  type SdkAssistantMessage,
  type SdkClient,
  type SdkSession,
} from "../../src/copilot.ts";
import { createLogger } from "../../src/logger.ts";
import type { CatalogModel } from "../../src/openai.ts";

export function reply(content: string): SdkAssistantMessage {
  return { data: { content } };
}

/** An error shaped like the one the SDK raises for a failed model request. */
export function sessionError(data: { errorType: string; statusCode?: number; message?: string }): Error {
  return Object.assign(new Error(data.message ?? "upstream failure"), { data });
}

export class FakeSession implements SdkSession {
  readonly sessionId: string;
  readonly config: CreateSessionOptions;
  readonly prompts: string[] = [];
  aborted = false;
  disconnected = false;
  private readonly sdk: FakeSdk;

  constructor(config: CreateSessionOptions, sdk: FakeSdk) {
    this.sessionId = config.sessionId ?? "generated-by-runtime";
    this.config = config;
    this.sdk = sdk;
  }

  emit(event: { type: string; data?: unknown; agentId?: string }): void {
    this.config.events?.onEvent?.(event as unknown as SessionEvent);
  }

  async sendAndWait(options: { prompt: string }): Promise<SdkAssistantMessage | undefined> {
    this.prompts.push(options.prompt);
    return this.sdk.respond(this, options.prompt);
  }

  async abort(): Promise<void> {
    this.aborted = true;
  }

  async disconnect(): Promise<void> {
    this.disconnected = true;
  }
}

export class FakeClient implements SdkClient {
  alive = false;
  stopped = false;
  forceStopped = false;
  listModelsCalls = 0;
  readonly sessions: FakeSession[] = [];
  readonly deleted: string[] = [];
  private readonly sdk: FakeSdk;

  constructor(sdk: FakeSdk) {
    this.sdk = sdk;
  }

  /** Simulates the runtime process dying. */
  kill(): void {
    this.alive = false;
  }

  private assertAlive(): void {
    if (!this.alive) throw new Error("Client not connected");
  }

  async start(): Promise<void> {
    if (this.sdk.startError !== undefined) throw this.sdk.startError;
    this.alive = true;
  }

  async stop(): Promise<unknown> {
    this.stopped = true;
    this.alive = false;
    return [];
  }

  async forceStop(): Promise<void> {
    this.forceStopped = true;
    this.alive = false;
  }

  async ping(): Promise<unknown> {
    this.assertAlive();
    return {};
  }

  async getStatus(): Promise<{ version: string }> {
    this.assertAlive();
    return { version: "fake" };
  }

  async getAuthStatus(): Promise<{ isAuthenticated: boolean; statusMessage?: string }> {
    this.assertAlive();
    return { isAuthenticated: this.sdk.authenticated, statusMessage: "Not authenticated" };
  }

  async listModels(): Promise<readonly CatalogModel[]> {
    this.assertAlive();
    this.listModelsCalls += 1;
    return this.sdk.models;
  }

  async createSession(config: CreateSessionOptions): Promise<SdkSession> {
    this.assertAlive();
    const session = new FakeSession(config, this.sdk);
    this.sessions.push(session);
    return session;
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.assertAlive();
    this.deleted.push(sessionId);
  }
}

/** Stands in for the Copilot SDK. Tests script its behavior through the public fields. */
export class FakeSdk {
  readonly clients: FakeClient[] = [];
  authenticated = true;
  startError: Error | undefined;
  models: CatalogModel[] = [
    { id: "auto" },
    { id: "claude-haiku-5.5", policy: { state: "enabled" }, supportedReasoningEfforts: ["low", "medium", "high"] },
    { id: "gpt-6-luna", policy: { state: "enabled" }, supportedReasoningEfforts: ["none", "low", "medium"] },
    { id: "blocked-model", policy: { state: "disabled" } },
  ];
  respond: (session: FakeSession, prompt: string) => Promise<SdkAssistantMessage | undefined> = async () =>
    reply("ok");

  readonly factory = (): SdkClient => {
    const client = new FakeClient(this);
    this.clients.push(client);
    return client;
  };

  /** The most recently created client. */
  get client(): FakeClient {
    const client = this.clients.at(-1);
    if (client === undefined) throw new Error("No client has been created yet");
    return client;
  }

  get sessions(): FakeSession[] {
    return this.clients.flatMap((client) => client.sessions);
  }

  get deleted(): string[] {
    return this.clients.flatMap((client) => client.deleted);
  }
}

export function captureLogs() {
  const lines: string[] = [];
  return { lines, logger: createLogger("debug", (line) => lines.push(line)) };
}

export function createService(sdk: FakeSdk, overrides: Partial<CopilotServiceOptions> = {}) {
  const logs = captureLogs();
  const service = new CopilotService({
    logger: logs.logger,
    clientFactory: sdk.factory,
    workingDirectory: "C:\\bridge-test-workspace",
    requestTimeoutMs: 1_000,
    modelCacheTtlMs: 60_000,
    heartbeatIntervalMs: 3_600_000,
    retryDelaysMs: [5],
    ...overrides,
  });
  return { service, lines: logs.lines };
}

export async function waitFor(condition: () => boolean, description: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
