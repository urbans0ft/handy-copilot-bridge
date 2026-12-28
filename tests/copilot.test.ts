import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { CreateSessionOptions } from "@microsoft/copilot-sdk";
import { DEFAULT_SYSTEM_PROMPT, SESSION_ID_PREFIX, type CompletionRequest, type CopilotServiceOptions } from "../src/copilot.ts";
import { BridgeError } from "../src/openai.ts";
import { createService, FakeSdk, reply, sessionError, waitFor } from "./helpers/fake-sdk.ts";

const never = new AbortController().signal;

function request(overrides: Partial<CompletionRequest> = {}): CompletionRequest {
  return { model: "claude-haiku-5.5", systemPrompt: undefined, prompt: "fix this text", reasoningEffort: undefined, ...overrides };
}

async function startService(t: TestContext, sdk = new FakeSdk(), overrides: Partial<CopilotServiceOptions> = {}) {
  const { service, lines } = createService(sdk, overrides);
  t.after(() => service.stop());
  await service.start();
  return { sdk, service, lines };
}

async function failure(promise: Promise<unknown>): Promise<BridgeError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof BridgeError, `expected a BridgeError, got ${String(error)}`);
    return error;
  }
  throw new assert.AssertionError({ message: "expected the request to fail" });
}

async function discarded(sdk: FakeSdk, count: number): Promise<void> {
  await waitFor(() => sdk.deleted.length === count, `${count} deleted session(s)`);
}

test("reuses one runtime and gives every request its own discarded session", async (t) => {
  const { sdk, service } = await startService(t);
  sdk.respond = async (_session, prompt) => reply(`done: ${prompt}`);

  const first = await service.complete(request({ prompt: "one" }), never);
  const second = await service.complete(request({ prompt: "two", model: "gpt-6-luna" }), never);
  await discarded(sdk, 2);

  assert.equal(first.content, "done: one");
  assert.deepEqual([second.content, second.model, second.finishReason], ["done: two", "gpt-6-luna", "stop"]);
  assert.equal(sdk.clients.length, 1);
  const [a, b] = sdk.sessions;
  assert.ok(a && b && a.sessionId !== b.sessionId);
  assert.ok(a.sessionId.startsWith(SESSION_ID_PREFIX));
  assert.deepEqual(a.prompts, ["one"]);
  assert.deepEqual(b.prompts, ["two"]);
  assert.ok(a.disconnected && b.disconnected && !a.aborted);
  assert.deepEqual(sdk.deleted.toSorted(), [a.sessionId, b.sessionId].toSorted());
  assert.equal(service.restartCount, 0);
});

test("creates sessions without tools, workspace context, memory or the ability to approve actions", async (t) => {
  const { sdk, service } = await startService(t);
  await service.complete(request(), never);
  const config = sdk.sessions[0]?.config as CreateSessionOptions;

  assert.deepEqual(config.tools?.availableTools, []);
  assert.deepEqual(await config.permissions?.onRequest?.({} as never, {} as never), { kind: "reject" });
  assert.equal(config.systemMessage?.mode, "replace");
  assert.equal(config.execution?.maxToolTurns, 1);
  assert.deepEqual(config.mcp?.servers, {});
  assert.ok(config.mcp?.disabledServers?.includes("github-mcp-server"));
  assert.equal(config.instructions?.skipCustomInstructions, true);
  assert.equal(config.skills?.enabled, false);
  assert.equal(config.extensions?.enabled, false);
  assert.equal(config.hooks?.enableHostHooks, false);
  assert.equal(config.state?.memory?.enabled, false);
  assert.equal(config.state?.enableCrossSessionStore, false);
  assert.equal(config.state?.infiniteSessions?.enabled, false);
  assert.equal(config.workingDirectory, "C:\\bridge-test-workspace");
  assert.equal(config.interaction, undefined);
});

test("forwards the system prompt, user text and reasoning effort", async (t) => {
  const { sdk, service } = await startService(t);
  const result = await service.complete(
    request({ systemPrompt: "Only fix grammar.", prompt: "me and him goes", reasoningEffort: "none" }),
    never,
  );
  await service.complete(request(), never);
  const [custom, fallback] = sdk.sessions.map((session) => session.config);

  assert.deepEqual(custom?.systemMessage, { mode: "replace", content: "Only fix grammar." });
  assert.deepEqual(sdk.sessions[0]?.prompts, ["me and him goes"]);
  assert.equal(custom?.inference?.reasoningEffort, "low");
  assert.equal(result.reasoningEffort, "low");
  assert.deepEqual(fallback?.systemMessage, { mode: "replace", content: DEFAULT_SYSTEM_PROMPT });
  assert.equal(fallback?.inference?.reasoningEffort, undefined);
});

test("rejects unknown, blocked and routing models without creating a session", async (t) => {
  const { sdk, service } = await startService(t);
  for (const model of ["no-such-model", "blocked-model", "auto"]) {
    const error = await failure(service.complete(request({ model }), never));
    assert.deepEqual([error.status, error.code], [404, "model_not_found"], model);
  }
  assert.equal(sdk.sessions.length, 0);
});

test("refreshes a stale catalog before reporting a model as unknown", async (t) => {
  let now = 0;
  const { sdk, service } = await startService(t, new FakeSdk(), { now: () => now });
  await waitFor(() => sdk.client.listModelsCalls === 1, "initial model discovery");

  sdk.models.push({ id: "newly-enabled-model", policy: { state: "enabled" } });
  now = 10_000;
  const result = await service.complete(request({ model: "newly-enabled-model" }), never);
  assert.equal(result.model, "newly-enabled-model");
  assert.equal(sdk.client.listModelsCalls, 2);
});

test("maps Copilot failures to HTTP errors and still discards the session", async (t) => {
  const { sdk, service } = await startService(t);
  const cases: [Parameters<typeof sessionError>[0], number, string][] = [
    [{ errorType: "rate_limit", statusCode: 429 }, 429, "rate_limit_exceeded"],
    [{ errorType: "quota", statusCode: 402 }, 429, "insufficient_quota"],
    [{ errorType: "context_limit" }, 413, "context_length_exceeded"],
    [{ errorType: "authentication", statusCode: 401 }, 503, "copilot_unauthenticated"],
    [{ errorType: "query", statusCode: 500, message: "upstream exploded" }, 502, "copilot_error"],
  ];
  for (const [data, status, code] of cases) {
    sdk.respond = async () => {
      throw sessionError(data);
    };
    const error = await failure(service.complete(request(), never));
    assert.deepEqual([error.status, error.code], [status, code], data.errorType);
  }
  await discarded(sdk, cases.length);
  assert.ok(sdk.sessions.every((session) => session.disconnected));
  assert.equal(sdk.sessions.length, cases.length, "failed requests must not be retried");
  assert.equal(service.state, "ready");
});

test("reports an error event as a failure even when the SDK returns text", async (t) => {
  const { sdk, service } = await startService(t);
  sdk.respond = async (session) => {
    session.emit({ type: "session.error", data: { errorType: "rate_limit", message: "slow down" } });
    return reply("Error: slow down");
  };
  const error = await failure(service.complete(request(), never));
  assert.equal(error.status, 429);
});

test("never returns empty or filtered output as a result", async (t) => {
  const { sdk, service } = await startService(t);

  sdk.respond = async () => reply("  \n");
  assert.equal((await failure(service.complete(request(), never))).code, "empty_response");

  sdk.respond = async () => undefined;
  assert.equal((await failure(service.complete(request(), never))).code, "empty_response");

  sdk.respond = async (session) => {
    session.emit({ type: "assistant.usage", data: { model: "m", finishReason: "content_filter" } });
    return reply("I can't help with that.");
  };
  const filtered = await failure(service.complete(request(), never));
  assert.deepEqual([filtered.status, filtered.code], [502, "content_filtered"]);
});

test("discards the response when the model attempts an action", async (t) => {
  const { sdk, service } = await startService(t);
  const attempts = [
    { type: "permission.requested", data: {} },
    { type: "tool.execution_start", data: {}, agentId: "sub-agent" },
    { type: "assistant.message", data: { content: "running it", toolRequests: [{ name: "powershell" }] } },
    { type: "assistant.usage", data: { model: "m", finishReason: "tool_calls" } },
  ];
  for (const event of attempts) {
    sdk.respond = async (session) => {
      session.emit(event);
      return reply("Done, I deleted the files.");
    };
    const error = await failure(service.complete(request(), never));
    assert.deepEqual([error.status, error.code], [502, "copilot_action_blocked"], event.type);
  }
});

test("joins a response split into parts and reports truncation and token usage", async (t) => {
  const { sdk, service } = await startService(t);
  sdk.respond = async (session) => {
    session.emit({ type: "assistant.message", data: { apiCallId: "earlier-call", content: "ignored " } });
    session.emit({ type: "assistant.message", data: { apiCallId: "call-1", content: "First half, " } });
    session.emit({ type: "assistant.message", data: { apiCallId: "call-1", content: "sub-agent chatter" }, agentId: "x" });
    session.emit({ type: "assistant.message", data: { apiCallId: "call-1", content: "second half" } });
    session.emit({ type: "assistant.usage", data: { model: "m", inputTokens: 40, outputTokens: 9, finishReason: "length" } });
    return reply("second half");
  };
  const result = await service.complete(request(), never);
  assert.equal(result.content, "First half, second half");
  assert.equal(result.finishReason, "length");
  assert.deepEqual(result.usage, { promptTokens: 40, completionTokens: 9 });
});

test("aborts inference and discards the session when the request is cancelled", async (t) => {
  const { sdk, service } = await startService(t);
  sdk.respond = () => new Promise(() => {});
  const controller = new AbortController();
  const pending = service.complete(request(), controller.signal);
  await waitFor(() => sdk.sessions[0]?.prompts.length === 1, "prompt submitted");

  controller.abort(new BridgeError(504, "timeout", "Copilot request timed out."));
  const error = await failure(pending);
  await discarded(sdk, 1);

  assert.deepEqual([error.status, error.code], [504, "timeout"]);
  assert.ok(sdk.sessions[0]?.aborted && sdk.sessions[0]?.disconnected);
  assert.equal(service.state, "ready");
});

test("restarts a crashed runtime without retrying the request that failed", async (t) => {
  const { sdk, service, lines } = await startService(t);
  const crashed = sdk.client;
  sdk.respond = async () => {
    crashed.kill();
    throw new Error("Connection is closed.");
  };

  const error = await failure(service.complete(request(), never));
  assert.deepEqual([error.status, error.code], [503, "copilot_unavailable"]);
  assert.equal(sdk.sessions.length, 1);

  await waitFor(() => service.state === "ready", "runtime restart");
  assert.equal(sdk.clients.length, 2);
  assert.ok(crashed.forceStopped);
  assert.equal(service.restartCount, 1);
  assert.ok(lines.some((line) => line.includes("Copilot runtime restarted") && line.includes("restarts=1")));

  sdk.respond = async () => reply("back again");
  assert.equal((await service.complete(request(), never)).content, "back again");
  assert.equal(sdk.client.sessions.length, 1);
});

test("notices a dead runtime between requests", async (t) => {
  const { sdk, service } = await startService(t, new FakeSdk(), { heartbeatIntervalMs: 10 });
  sdk.client.kill();
  await waitFor(() => sdk.clients.length === 2 && service.state === "ready", "heartbeat-triggered restart");
  assert.equal(service.restartCount, 1);
});

test("stays unavailable until Copilot is authenticated, then connects by itself", async (t) => {
  const sdk = new FakeSdk();
  sdk.authenticated = false;
  const { service, lines } = await startService(t, sdk);

  assert.equal(service.state, "unauthenticated");
  const error = await failure(service.complete(request(), never));
  assert.deepEqual([error.status, error.code], [503, "copilot_unauthenticated"]);
  assert.ok(lines.some((line) => line.includes("[ERROR]") && line.includes("Copilot is not authenticated")));
  assert.ok(sdk.clients.every((client) => client.forceStopped), "failed runtimes must not be left running");

  sdk.authenticated = true;
  await waitFor(() => service.state === "ready", "connection after login");
  assert.equal(service.restartCount, 0);
});

test("signs in once and checks the saved login from a fresh runtime", async (t) => {
  const sdk = new FakeSdk();
  sdk.authenticated = false;
  let attempts = 0;
  const clientFactory = () => Object.assign(sdk.factory(), {
    signIn: async () => {
      attempts += 1;
      sdk.authenticated = true;
    },
  });
  const { service } = await startService(t, sdk, { clientFactory });
  assert.equal(service.state, "ready");
  assert.equal(attempts, 1);
  assert.equal(sdk.clients.length, 2);
  assert.ok(sdk.clients[0]?.stopped);
});

test("does not repeatedly start sign-in when approval does not produce a usable login", async (t) => {
  const sdk = new FakeSdk();
  sdk.authenticated = false;
  let attempts = 0;
  const { service, lines } = await startService(t, sdk, {
    clientFactory: () => Object.assign(sdk.factory(), {
      signIn: async () => { attempts += 1; },
    }),
  });
  await waitFor(() => sdk.clients.length >= 3, "retry after sign-in");
  assert.deepEqual([(await failure(service.listModels())).status, attempts], [503, 1]);
  assert.ok(lines.some((line) => line.includes("did not activate the saved login")));
});

test("cancels a pending GitHub sign-in when stopped", async () => {
  const sdk = new FakeSdk();
  sdk.authenticated = false;
  let signal: AbortSignal | undefined;
  const { service } = createService(sdk, {
    clientFactory: () => Object.assign(sdk.factory(), {
      signIn: async (abort: AbortSignal) => {
        signal = abort;
        await new Promise<void>((_resolve, reject) => {
          abort.addEventListener("abort", () => reject(abort.reason), { once: true });
        });
      },
    }),
  });
  const start = service.start();
  try {
    await waitFor(() => signal !== undefined, "pending sign-in");
    assert.equal((await failure(service.listModels())).code, "copilot_unauthenticated");
  } finally {
    await service.stop();
    await start;
  }
  assert.ok(signal?.aborted);
  assert.ok(sdk.client.forceStopped);
});

test("keeps retrying when the runtime cannot start", async (t) => {
  const sdk = new FakeSdk();
  sdk.startError = new Error("spawn copilot.exe ENOENT");
  const { service } = await startService(t, sdk);

  assert.equal(service.state, "disconnected");
  assert.equal((await failure(service.listModels())).status, 503);
  await waitFor(() => sdk.clients.length >= 3, "repeated start attempts");

  sdk.startError = undefined;
  await waitFor(() => service.state === "ready", "eventual start");
});

test("caches the model list for the configured time", async (t) => {
  let now = 0;
  const { sdk, service } = await startService(t, new FakeSdk(), { now: () => now, modelCacheTtlMs: 1_000 });
  await waitFor(() => sdk.client.listModelsCalls === 1, "initial model discovery");

  const ids = (await service.listModels()).map((model) => model.id);
  await service.listModels();
  assert.deepEqual(ids, ["claude-haiku-5.5", "gpt-6-luna"]);
  assert.equal(sdk.client.listModelsCalls, 1);

  now = 1_001;
  sdk.models = [{ id: "only-model", policy: { state: "enabled" } }];
  assert.deepEqual(await service.listModels(), [{ id: "only-model", reasoningEfforts: [] }]);
  assert.equal(sdk.client.listModelsCalls, 2);
});

test("removes sessions left behind by an earlier run, and only those", async (t) => {
  const leftover = `${SESSION_ID_PREFIX}0b9f8c2e-51a4-4d7e-9c33-7f2a6e1d4b85`;
  const { sdk } = await startService(t, new FakeSdk(), {
    listOrphanedSessionIds: async () => [leftover, "3c1e7a5b-2d4c-4e8f-8a1b-3c5d7e9f1a2b", `${SESSION_ID_PREFIX}not-a-uuid`],
  });
  await waitFor(() => sdk.deleted.length > 0, "leftover removal");
  assert.deepEqual(sdk.deleted, [leftover]);
});

test("stops the runtime on shutdown and rejects later requests", async (t) => {
  const { sdk, service } = await startService(t);
  await service.stop();
  assert.ok(sdk.client.stopped);
  assert.equal(service.state, "stopped");
  assert.equal((await failure(service.complete(request(), never))).status, 503);
  assert.equal(sdk.clients.length, 1);
});
