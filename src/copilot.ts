import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";
import type { CreateSessionOptions, SessionEvent } from "@microsoft/copilot-sdk";
import type { Logger } from "./logger.ts";
import {
  BridgeError,
  resolveReasoningEffort,
  selectUsableModels,
  type BridgeModel,
  type CatalogModel,
  type FinishReason,
  type TokenUsage,
} from "./openai.ts";

export const SESSION_ID_PREFIX = "handy-bridge-";
const SESSION_ID_PATTERN = /^handy-bridge-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Started by the runtime for every session unless disabled by name. */
const BUILTIN_GITHUB_MCP_SERVER = "github-mcp-server";

/**
 * Used only when a request carries no system message. It deliberately says
 * nothing about how to transform text: that is the job of the Handy prompt.
 */
export const DEFAULT_SYSTEM_PROMPT =
  "You are a text-processing assistant behind an API. Follow the instructions given in the conversation and reply with only the resulting text. You have no tools and cannot take actions, read files, or access the network.";

const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 8_000;
const MODEL_LIST_TIMEOUT_MS = 20_000;
const CLEANUP_STEP_TIMEOUT_MS = 5_000;
const HEARTBEAT_TIMEOUT_MS = 5_000;
const PROBE_TIMEOUT_MS = 2_000;
/** A stale catalog is refreshed before a model is reported as unknown, but not more often than this. */
const MODEL_REVALIDATE_MIN_AGE_MS = 5_000;
const MODEL_UNAVAILABLE_PATTERN = /model\b.*\bis not available|unknown model|model not found/i;

export type CopilotState = "starting" | "ready" | "disconnected" | "unauthenticated" | "stopped";

export interface SdkAssistantMessage {
  data: { content: string };
}

export interface SdkSession {
  readonly sessionId: string;
  sendAndWait(options: { prompt: string }, timeout?: number): Promise<SdkAssistantMessage | undefined>;
  abort(): Promise<void>;
  disconnect(): Promise<void>;
}

/** The slice of the Copilot SDK the bridge depends on; tests substitute a fake. */
export interface SdkClient {
  start(): Promise<void>;
  stop(): Promise<unknown>;
  forceStop(): Promise<void>;
  ping(): Promise<unknown>;
  getStatus(): Promise<{ version: string }>;
  getAuthStatus(): Promise<{ isAuthenticated: boolean; statusMessage?: string | undefined }>;
  signIn?: (signal: AbortSignal) => Promise<void>;
  listModels(): Promise<readonly CatalogModel[]>;
  createSession(config: CreateSessionOptions): Promise<SdkSession>;
  deleteSession(sessionId: string): Promise<void>;
}

export interface CompletionRequest {
  model: string;
  systemPrompt: string | undefined;
  prompt: string;
  reasoningEffort: string | undefined;
  /** For log correlation only. */
  requestId?: number;
}

export interface CompletionResult {
  model: string;
  content: string;
  finishReason: FinishReason;
  usage: TokenUsage | undefined;
  reasoningEffort: string | undefined;
  sessionMs: number;
  inferenceMs: number;
}

export interface CopilotServiceOptions {
  logger: Logger;
  clientFactory: () => SdkClient;
  /** Empty directory used as the working directory of every session. */
  workingDirectory: string;
  requestTimeoutMs: number;
  modelCacheTtlMs: number;
  /** Session IDs left on disk by an earlier bridge process or a crashed runtime. */
  listOrphanedSessionIds?: () => Promise<string[]>;
  heartbeatIntervalMs?: number;
  retryDelaysMs?: readonly number[];
  now?: () => number;
}

interface SessionErrorInfo {
  errorType?: string;
  statusCode?: number;
  message?: string;
  retryAfterSeconds?: number;
}

class NotAuthenticatedError extends Error {}

const SIGN_IN_HINT = "Complete GitHub sign-in in the bridge window, or restart the bridge in a terminal to try again.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function describe(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

function elapsedSince(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Rejects with the signal's reason as soon as it aborts; the underlying work is cleaned up separately. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) {
      promise.catch(() => {});
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function abortError(signal: AbortSignal): BridgeError {
  return signal.reason instanceof BridgeError
    ? signal.reason
    : new BridgeError(504, "timeout", "Copilot request timed out.", { cause: signal.reason });
}

function unavailable(state: CopilotState, cause?: unknown): BridgeError {
  const headers = { "Retry-After": "2" };
  if (state === "unauthenticated") {
    return new BridgeError(
      503,
      "copilot_unauthenticated",
      `Copilot is not authenticated. ${SIGN_IN_HINT}`,
      { headers, cause },
    );
  }
  return new BridgeError(503, "copilot_unavailable", "The Copilot runtime is not available. Try again shortly.", {
    headers,
    cause,
  });
}

function sessionErrorFrom(error: unknown): SessionErrorInfo | undefined {
  if (isRecord(error) && isRecord(error.data) && typeof error.data.errorType === "string") {
    return error.data as SessionErrorInfo;
  }
  return undefined;
}

function classifySessionError(info: SessionErrorInfo): BridgeError {
  const detail = info.message ? `: ${describe(info.message)}` : ".";
  const status = info.statusCode;
  if (info.errorType === "rate_limit" || status === 429) {
    const retryAfter = info.retryAfterSeconds;
    return new BridgeError(429, "rate_limit_exceeded", `Copilot rate limit reached${detail}`, {
      headers: retryAfter && retryAfter > 0 ? { "Retry-After": String(Math.ceil(retryAfter)) } : {},
    });
  }
  if (info.errorType === "quota" || info.errorType === "session_limits" || status === 402) {
    return new BridgeError(429, "insufficient_quota", `Copilot quota exceeded${detail}`);
  }
  if (info.errorType === "authentication" || status === 401) {
    return new BridgeError(503, "copilot_unauthenticated", `Copilot authentication failed${detail}`);
  }
  if (info.errorType === "context_limit" || status === 413) {
    return new BridgeError(413, "context_length_exceeded", `The request is too large for the selected model${detail}`);
  }
  if (info.errorType === "capacity" || status === 503 || status === 529) {
    return new BridgeError(503, "copilot_overloaded", `Copilot is temporarily unavailable${detail}`);
  }
  return new BridgeError(502, "copilot_error", `Copilot request failed${detail}`);
}

/** Event types that only occur when the model tries to act rather than answer. */
const ACTION_EVENT_TYPES: ReadonlySet<string> = new Set([
  "permission.requested",
  "tool.execution_start",
  "tool.user_requested",
  "external_tool.requested",
  "subagent.started",
  "skill.invoked",
  "hook.start",
]);

/** Collects what a single turn produced. Holds content in memory only until the response is built. */
class TurnObserver {
  private readonly messages: { apiCallId: string | undefined; content: string }[] = [];
  finishReason: string | undefined;
  usage: TokenUsage | undefined;
  error: SessionErrorInfo | undefined;
  actionAttempted = false;
  connectedMcpServers: string[] = [];

  readonly handle = (event: SessionEvent): void => {
    if (ACTION_EVENT_TYPES.has(event.type)) this.actionAttempted = true;
    if (event.agentId) return;
    switch (event.type) {
      case "assistant.message":
        this.messages.push({ apiCallId: event.data.apiCallId, content: event.data.content });
        if (event.data.toolRequests?.length) this.actionAttempted = true;
        break;
      case "assistant.usage":
        this.finishReason = event.data.finishReason;
        this.usage = {
          promptTokens: event.data.inputTokens ?? 0,
          completionTokens: event.data.outputTokens ?? 0,
        };
        break;
      case "session.error":
        this.error = event.data;
        break;
      case "session.mcp_servers_loaded":
        this.connectedMcpServers = event.data.servers
          .filter((server) => server.status === "connected")
          .map((server) => server.name);
        break;
      default:
        break;
    }
  };

  /**
   * A model call can be split into several messages at reasoning boundaries;
   * the complete text is every part of the final call, in order.
   */
  content(reply: SdkAssistantMessage | undefined): string | undefined {
    const last = this.messages.at(-1);
    if (last?.apiCallId !== undefined) {
      return this.messages
        .filter((message) => message.apiCallId === last.apiCallId)
        .map((message) => message.content)
        .join("");
    }
    return reply?.data.content ?? last?.content;
  }
}

/**
 * Session configuration for pure text transformation: no tools, no agent
 * prompt, no workspace context, no memory, and nothing discovered from disk.
 */
export function buildSessionConfig(options: {
  sessionId: string;
  model: string;
  systemPrompt: string | undefined;
  reasoningEffort: string | undefined;
  workingDirectory: string;
  onEvent: (event: SessionEvent) => void;
}): CreateSessionOptions {
  return {
    sessionId: options.sessionId,
    model: options.model,
    clientName: "handy-copilot-bridge",
    workingDirectory: options.workingDirectory,
    enableConfigDiscovery: false,
    inference: options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort },
    systemMessage: { mode: "replace", content: options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT },
    tools: { availableTools: [], manageScheduleEnabled: false },
    permissions: { onRequest: () => ({ kind: "reject" }) },
    execution: { maxToolTurns: 1 },
    instructions: { skipCustomInstructions: true, onDemandDiscovery: false },
    skills: { enabled: false, includedBuiltinSkills: [] },
    agents: { localDiscoveryOnly: true, includedBuiltinAgents: [] },
    extensions: { enabled: false },
    plugins: { directories: [] },
    mcp: { servers: {}, disabledServers: [BUILTIN_GITHUB_MCP_SERVER], oauthTokenStorage: "in-memory" },
    hooks: { enableRepositoryHooks: false, enableHostHooks: false },
    git: { coauthorEnabled: false, enableHostGitOperations: false },
    github: { telemetryEnabled: false },
    experiments: { enableExperimentalMode: false },
    state: {
      infiniteSessions: { enabled: false },
      memory: { enabled: false },
      skipEmbeddingRetrieval: true,
      embeddingCacheStorage: "in-memory",
      enableCrossSessionStore: false,
    },
    events: { onEvent: options.onEvent },
  };
}

/**
 * Creates the real SDK client: one Copilot CLI child process spoken to over stdio.
 *
 * The SDK's "empty" mode would switch off agent features by default, but it
 * also disables the OS credential store and therefore the existing Copilot
 * login. "coding-agent" mode keeps that login; buildSessionConfig turns the
 * agent features off explicitly instead.
 */
export function createSdkClient(options: {
  cliPath: string | undefined;
  workingDirectory: string;
  version: string;
  showDeviceCode?: (url: string, code: string) => void;
}): SdkClient {
  const client = new CopilotClient({
    mode: "coding-agent",
    runtime: RuntimeConnection.forSpawnedStdio({
      ...(options.cliPath === undefined ? {} : { path: options.cliPath }),
      workingDirectory: options.workingDirectory,
      sessionIdleTimeoutSeconds: 300,
    }),
    observability: { logLevel: "error" },
    clientInfo: { applicationName: "handy-copilot-bridge", applicationVersion: options.version },
  });
  const showDeviceCode = options.showDeviceCode;
  return {
    start: () => client.start(),
    stop: () => client.stop(),
    forceStop: () => client.forceStop(),
    ping: () => client.ping(),
    getStatus: () => client.getStatus(),
    getAuthStatus: () => client.getAuthStatus(),
    ...(showDeviceCode === undefined
      ? {}
      : { signIn: (signal: AbortSignal) => signInToGitHub(client.rpc.account.authenticate, showDeviceCode, signal) }),
    // client.listModels() caches until disconnect, which would defeat refreshing.
    listModels: async () => (await client.rpc.models.list({})).models,
    createSession: async (config) => {
      const session = await client.createSession(config);
      try {
        await session.rpc.options.update({ plugins: { installed: [] } });
      } catch (error) {
        await session.disconnect().catch(() => {});
        throw error;
      }
      return session;
    },
    deleteSession: (sessionId) => client.deleteSession(sessionId),
  };
}

async function signInToGitHub(
  auth: CopilotClient["rpc"]["account"]["authenticate"],
  showDeviceCode: (url: string, code: string) => void,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const flow = await raceAbort(
    withTimeout(auth.begin({ kind: "gitHub", method: "device-code" }), START_TIMEOUT_MS, "GitHub sign-in setup"),
    signal,
  );
  let step = await raceAbort(withTimeout(auth.advance(flow), START_TIMEOUT_MS, "GitHub device code"), signal);
  if (step.kind === "device-code") {
    showDeviceCode(step.verificationUri, step.userCode);
    step = await raceAbort(withTimeout(auth.advance(flow), step.expiresIn * 1_000, "GitHub approval"), signal);
  }
  // If secure storage is unavailable, stopping the connection discards the pending flow.
  switch (step.kind) {
    case "completed":
      return;
    case "failed":
      throw new NotAuthenticatedError(`GitHub sign-in failed (${step.reason}).`);
    case "plaintext-consent-required":
      throw new NotAuthenticatedError("GitHub sign-in requires a secure Windows credential store.");
    default:
      throw new NotAuthenticatedError("GitHub sign-in returned an unexpected step.");
  }
}

/** Lists bridge session directories under the Copilot home; other sessions are never touched. */
export async function listBridgeSessionIds(copilotHome: string): Promise<string[]> {
  try {
    const entries = await readdir(join(copilotHome, "session-state"), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() && SESSION_ID_PATTERN.test(entry.name)).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** Owns the single Copilot runtime and runs each dictation in its own throwaway session. */
export class CopilotService {
  private readonly options: CopilotServiceOptions;
  private readonly logger: Logger;
  private readonly retryDelaysMs: readonly number[];
  private readonly now: () => number;

  private currentState: CopilotState = "stopped";
  private client: SdkClient | undefined;
  private connecting: Promise<void> | undefined;
  private signingIn: AbortController | undefined;
  private attemptedSignIn = false;
  private retryTimer: NodeJS.Timeout | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private stopping = false;
  private everConnected = false;
  private failedAttempts = 0;
  private restarts = 0;

  private models: { list: BridgeModel[]; fetchedAt: number } | undefined;
  private modelsInFlight: Promise<BridgeModel[]> | undefined;
  private readonly cleanups = new Set<Promise<void>>();
  private readonly activeSessionIds = new Set<string>();
  private readonly reportedMcpServers = new Set<string>();

  constructor(options: CopilotServiceOptions) {
    this.options = options;
    this.logger = options.logger;
    this.retryDelaysMs = options.retryDelaysMs ?? [1_000, 2_000, 5_000, 10_000, 30_000];
    this.now = options.now ?? Date.now;
  }

  get state(): CopilotState {
    return this.currentState;
  }

  get restartCount(): number {
    return this.restarts;
  }

  /** Makes the first connection attempt. Failures are logged and retried in the background. */
  async start(): Promise<void> {
    this.stopping = false;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.signingIn?.abort();
    clearTimeout(this.retryTimer);
    this.stopHeartbeat();
    await this.connecting;
    await withTimeout(Promise.allSettled([...this.cleanups]), CLEANUP_STEP_TIMEOUT_MS * 3, "session cleanup").catch(
      () => {},
    );

    const client = this.client;
    this.client = undefined;
    this.currentState = "stopped";
    if (client === undefined) return;
    try {
      await withTimeout(client.stop(), STOP_TIMEOUT_MS, "Copilot runtime shutdown");
    } catch (error) {
      this.logger.warn("Copilot runtime did not stop cleanly; terminating it", { reason: describe(error) });
      await client.forceStop().catch(() => {});
    }
    this.logger.info("Copilot runtime stopped", { restarts: this.restarts });
  }

  /**
   * Usable models for the authenticated account. Results are cached for
   * `maxAgeMs` (the configured TTL by default); concurrent callers share one fetch.
   */
  async listModels(options: { maxAgeMs?: number; signal?: AbortSignal } = {}): Promise<BridgeModel[]> {
    const maxAgeMs = options.maxAgeMs ?? this.options.modelCacheTtlMs;
    if (this.models !== undefined && this.now() - this.models.fetchedAt < maxAgeMs) return this.models.list;

    const client = this.requireClient();
    this.modelsInFlight ??= this.fetchModels(client).finally(() => {
      this.modelsInFlight = undefined;
    });
    return options.signal === undefined ? this.modelsInFlight : raceAbort(this.modelsInFlight, options.signal);
  }

  /**
   * Runs one prompt in a fresh session and returns the model's text. The
   * session is discarded afterwards whatever the outcome. Never retries.
   */
  async complete(request: CompletionRequest, signal: AbortSignal): Promise<CompletionResult> {
    const client = this.requireClient();
    let model: BridgeModel;
    try {
      signal.throwIfAborted();
      model = await this.resolveModel(request.model, signal);
    } catch (error) {
      throw signal.aborted ? abortError(signal) : error;
    }
    const reasoningEffort = resolveReasoningEffort(request.reasoningEffort, model);

    const sessionId = `${SESSION_ID_PREFIX}${randomUUID()}`;
    const observer = new TurnObserver();
    const config = buildSessionConfig({
      sessionId,
      model: model.id,
      systemPrompt: request.systemPrompt,
      reasoningEffort,
      workingDirectory: this.options.workingDirectory,
      onEvent: observer.handle,
    });

    this.activeSessionIds.add(sessionId);
    const startedAt = performance.now();
    const creation = client.createSession(config);
    let interrupted = true;
    try {
      const session = await raceAbort(creation, signal);
      const sessionMs = elapsedSince(startedAt);

      const inferenceStartedAt = performance.now();
      const reply = await raceAbort(
        session.sendAndWait({ prompt: request.prompt }, this.options.requestTimeoutMs + 10_000),
        signal,
      );
      const inferenceMs = elapsedSince(inferenceStartedAt);
      interrupted = false;

      this.reportMcpServers(observer.connectedMcpServers);
      if (observer.actionAttempted || observer.finishReason === "tool_calls") {
        throw new BridgeError(
          502,
          "copilot_action_blocked",
          "The model attempted to use a tool, which the bridge does not permit. The response was discarded.",
        );
      }
      if (observer.error !== undefined) throw classifySessionError(observer.error);
      if (observer.finishReason === "content_filter") {
        throw new BridgeError(502, "content_filtered", "The model declined to process this text.");
      }
      const content = observer.content(reply);
      if (content === undefined || content.trim() === "") {
        throw new BridgeError(502, "empty_response", "Copilot returned an empty response.");
      }
      return {
        model: model.id,
        content,
        finishReason: observer.finishReason === "length" ? "length" : "stop",
        usage: observer.usage,
        reasoningEffort,
        sessionMs,
        inferenceMs,
      };
    } catch (error) {
      throw await this.translateTurnFailure(client, error, signal, observer);
    } finally {
      this.scheduleCleanup(client, sessionId, creation, interrupted, request.requestId);
    }
  }

  private requireClient(): SdkClient {
    if (this.currentState === "ready" && this.client !== undefined) return this.client;
    throw unavailable(this.currentState);
  }

  private connect(): Promise<void> {
    this.connecting ??= this.attemptConnection().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async attemptConnection(): Promise<void> {
    if (this.stopping) return;
    this.currentState = "starting";
    const startedAt = performance.now();
    let client: SdkClient | undefined;
    try {
      client = this.options.clientFactory();
      await withTimeout(client.start(), START_TIMEOUT_MS, "Copilot runtime startup");
      let auth = await withTimeout(client.getAuthStatus(), START_TIMEOUT_MS, "Copilot authentication check");
      if (!auth.isAuthenticated && !this.stopping && !this.attemptedSignIn && client.signIn !== undefined) {
        this.currentState = "unauthenticated";
        this.attemptedSignIn = true;
        const signingIn = new AbortController();
        this.signingIn = signingIn;
        this.logger.info("Starting GitHub sign-in");
        try {
          await client.signIn(signingIn.signal);
        } catch (error) {
          // Do not log SDK errors from the authorization flow, which may contain sign-in details.
          if (error instanceof NotAuthenticatedError) throw error;
          throw new NotAuthenticatedError("GitHub sign-in did not finish. Close and restart the bridge to try again.");
        } finally {
          this.signingIn = undefined;
        }
        // Check the saved login from a fresh connection, not just the flow's result.
        await withTimeout(client.stop(), STOP_TIMEOUT_MS, "Copilot sign-in runtime shutdown");
        if (this.stopping) return;
        client = this.options.clientFactory();
        await withTimeout(client.start(), START_TIMEOUT_MS, "Copilot runtime startup after sign-in");
        auth = await withTimeout(client.getAuthStatus(), START_TIMEOUT_MS, "Copilot authentication check");
        if (!auth.isAuthenticated) {
          throw new NotAuthenticatedError("GitHub approval completed, but the SDK did not activate the saved login.");
        }
      }
      if (!auth.isAuthenticated) throw new NotAuthenticatedError(auth.statusMessage ?? "not authenticated");
      const status = await withTimeout(client.getStatus(), START_TIMEOUT_MS, "Copilot status check");
      if (this.stopping) {
        await client.forceStop().catch(() => {});
        return;
      }

      this.client = client;
      this.currentState = "ready";
      this.failedAttempts = 0;
      if (this.everConnected) this.restarts += 1;
      this.logger.info(this.everConnected ? "Copilot runtime restarted" : "Copilot runtime connected", {
        version: status.version,
        duration: `${elapsedSince(startedAt)}ms`,
        restarts: this.everConnected ? this.restarts : undefined,
      });
      this.everConnected = true;
      this.startHeartbeat(client);
      void this.removeOrphanedSessions(client);
      void this.listModels({ maxAgeMs: 0 }).catch(() => {});
    } catch (error) {
      await client?.forceStop().catch(() => {});
      if (this.stopping) return;
      const unauthenticated = error instanceof NotAuthenticatedError;
      this.currentState = unauthenticated ? "unauthenticated" : "disconnected";
      this.failedAttempts += 1;
      const delay = this.retryDelaysMs[Math.min(this.failedAttempts, this.retryDelaysMs.length) - 1] ?? 30_000;
      const report = this.failedAttempts === 1 ? this.logger.error : this.logger.warn;
      report(
        unauthenticated
          ? `Copilot is not authenticated. ${SIGN_IN_HINT}`
          : "Copilot runtime failed to start",
        { reason: describe(error), attempt: this.failedAttempts, retryIn: `${delay}ms` },
      );
      this.scheduleReconnect(delay);
    }
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.stopping) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => void this.connect(), delayMs);
  }

  private startHeartbeat(client: SdkClient): void {
    this.stopHeartbeat();
    let pending = false;
    this.heartbeatTimer = setInterval(() => {
      if (pending) return;
      pending = true;
      withTimeout(client.ping(), HEARTBEAT_TIMEOUT_MS, "heartbeat").then(
        () => {
          pending = false;
        },
        (error: unknown) => {
          pending = false;
          this.handleDisconnect(client, describe(error));
        },
      );
    }, this.options.heartbeatIntervalMs ?? 10_000);
    this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  /** Discards a dead runtime and schedules its replacement. In-flight requests are not retried. */
  private handleDisconnect(client: SdkClient, reason: string): void {
    if (this.client !== client || this.stopping) return;
    this.client = undefined;
    this.currentState = "disconnected";
    this.models = undefined;
    this.stopHeartbeat();
    this.logger.warn("Copilot runtime disconnected", { reason });
    void client
      .forceStop()
      .catch(() => {})
      .finally(() => this.scheduleReconnect(0));
  }

  private async isAlive(client: SdkClient): Promise<boolean> {
    if (this.client !== client) return false;
    try {
      await withTimeout(client.ping(), PROBE_TIMEOUT_MS, "runtime probe");
      return true;
    } catch {
      return false;
    }
  }

  private async fetchModels(client: SdkClient): Promise<BridgeModel[]> {
    const startedAt = performance.now();
    try {
      const catalog = await withTimeout(client.listModels(), MODEL_LIST_TIMEOUT_MS, "Model discovery");
      const list = selectUsableModels(catalog);
      if (this.client === client) this.models = { list, fetchedAt: this.now() };
      this.logger.info(`Available models: ${list.length}`, { duration: `${elapsedSince(startedAt)}ms` });
      return list;
    } catch (error) {
      this.logger.warn("Model discovery failed", { reason: describe(error) });
      throw await this.translateFailure(client, error, "Failed to retrieve the model list from Copilot");
    }
  }

  private async resolveModel(id: string, signal: AbortSignal): Promise<BridgeModel> {
    // Dictations use the cached catalog whatever its age so they never wait for discovery.
    let list = await this.listModels({ maxAgeMs: Number.POSITIVE_INFINITY, signal });
    let model = list.find((candidate) => candidate.id === id);
    const cachedAt = this.models?.fetchedAt;
    if (model === undefined && cachedAt !== undefined && this.now() - cachedAt >= MODEL_REVALIDATE_MIN_AGE_MS) {
      list = await this.listModels({ maxAgeMs: 0, signal });
      model = list.find((candidate) => candidate.id === id);
    }
    if (model === undefined) throw this.unknownModel(id);
    return model;
  }

  private unknownModel(id: string): BridgeError {
    return new BridgeError(
      404,
      "model_not_found",
      `The model "${id}" does not exist or is not available to this Copilot account.`,
    );
  }

  private async translateTurnFailure(
    client: SdkClient,
    error: unknown,
    signal: AbortSignal,
    observer: TurnObserver,
  ): Promise<BridgeError> {
    if (signal.aborted) return abortError(signal);
    if (error instanceof BridgeError) return error;
    const sessionError = observer.error ?? sessionErrorFrom(error);
    if (sessionError !== undefined) return classifySessionError(sessionError);
    if (MODEL_UNAVAILABLE_PATTERN.test(describe(error))) {
      this.models = undefined;
      return new BridgeError(404, "model_not_found", "The requested model is not available to this Copilot account.", {
        cause: error,
      });
    }
    return this.translateFailure(client, error, "Copilot request failed");
  }

  private async translateFailure(client: SdkClient, error: unknown, summary: string): Promise<BridgeError> {
    if (error instanceof BridgeError) return error;
    if (!(await this.isAlive(client))) {
      this.handleDisconnect(client, describe(error));
      return unavailable("disconnected", error);
    }
    const sessionError = sessionErrorFrom(error);
    if (sessionError !== undefined) return classifySessionError(sessionError);
    return new BridgeError(502, "copilot_error", `${summary}: ${describe(error)}`, { cause: error });
  }

  /**
   * Aborts unfinished inference, disconnects the session and deletes its
   * persisted state. Runs after the response is decided so it never delays it.
   */
  private scheduleCleanup(
    client: SdkClient,
    sessionId: string,
    creation: Promise<SdkSession>,
    interrupted: boolean,
    requestId: number | undefined,
  ): void {
    const step = async (name: string, action: () => Promise<unknown>, expectedToFail: boolean) => {
      try {
        await withTimeout(action(), CLEANUP_STEP_TIMEOUT_MS, `session ${name}`);
      } catch (error) {
        const report = expectedToFail || this.client !== client ? this.logger.debug : this.logger.warn;
        report("Session cleanup step failed", { step: name, request: requestId, reason: describe(error) });
      }
    };
    const task = (async () => {
      const session = await withTimeout(creation, CLEANUP_STEP_TIMEOUT_MS, "session creation").catch(() => undefined);
      if (session !== undefined) {
        if (interrupted) await step("abort", () => session.abort(), true);
        await step("disconnect", () => session.disconnect(), false);
      }
      await step("delete", () => client.deleteSession(sessionId), session === undefined);
    })().finally(() => {
      this.activeSessionIds.delete(sessionId);
      this.cleanups.delete(task);
    });
    this.cleanups.add(task);
  }

  private async removeOrphanedSessions(client: SdkClient): Promise<void> {
    if (this.options.listOrphanedSessionIds === undefined) return;
    try {
      const ids = (await this.options.listOrphanedSessionIds()).filter(
        (id) => SESSION_ID_PATTERN.test(id) && !this.activeSessionIds.has(id),
      );
      let removed = 0;
      for (const id of ids) {
        try {
          await withTimeout(client.deleteSession(id), CLEANUP_STEP_TIMEOUT_MS, "session delete");
          removed += 1;
        } catch (error) {
          this.logger.warn("Could not remove a leftover bridge session", { session: id, reason: describe(error) });
        }
      }
      if (ids.length > 0) this.logger.info("Removed leftover bridge sessions", { removed, found: ids.length });
    } catch (error) {
      this.logger.warn("Leftover session check failed", { reason: describe(error) });
    }
  }

  /** Sessions disable MCP; a connected server means that protection is not taking effect. */
  private reportMcpServers(names: readonly string[]): void {
    for (const name of names) {
      if (this.reportedMcpServers.has(name)) continue;
      this.reportedMcpServers.add(name);
      this.logger.warn("An MCP server connected to a bridge session; its tools remain blocked", { server: name });
    }
  }
}
