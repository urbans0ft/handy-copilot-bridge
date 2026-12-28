import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { test, type TestContext } from "node:test";
import type { Config } from "../src/config.ts";
import { createBridgeServer } from "../src/server.ts";
import { captureLogs, createService, FakeSdk, reply, sessionError, waitFor } from "./helpers/fake-sdk.ts";

const API_KEY = "k3Yz9QmT4vLx8RbN2cWd7HjF5sGa1PeU6oIt0ZyXwVu";

interface ErrorResponse {
  error: { message: string; type: string; code: string };
}

async function startBridge(t: TestContext, options: { config?: Partial<Config>; sdk?: FakeSdk } = {}) {
  const sdk = options.sdk ?? new FakeSdk();
  const config: Config = {
    host: "127.0.0.1",
    port: 0,
    copilotCliPath: undefined,
    apiKey: API_KEY,
    requestTimeoutMs: 2_000,
    maxConcurrentRequests: 1,
    logLevel: "debug",
    maxBodyBytes: 4_096,
    modelCacheTtlMs: 60_000,
    ...options.config,
  };
  const logs = captureLogs();
  const { service } = createService(sdk, { logger: logs.logger, requestTimeoutMs: config.requestTimeoutMs });
  const server = createBridgeServer({ config, copilot: service, logger: logs.logger });
  t.after(async () => {
    await server.close();
    await service.stop();
  });
  await service.start();
  const { port } = await server.listen();
  const url = `http://127.0.0.1:${port}`;

  const call = (path: string, init: RequestInit = {}) =>
    fetch(`${url}${path}`, { ...init, headers: { Authorization: `Bearer ${API_KEY}`, ...init.headers } });
  const chat = (body: unknown, init: RequestInit = {}) =>
    call("/v1/chat/completions", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      ...init,
      headers: { "Content-Type": "application/json", ...init.headers },
    });
  return { sdk, service, port, url, lines: logs.lines, call, chat };
}

const dictation = (content = "I have sent you the file yesterday.", model = "claude-haiku-5.5") => ({
  model,
  messages: [{ role: "user", content }],
  stream: false,
  reasoning_effort: "none",
});

async function errorOf(response: Response): Promise<[number, string]> {
  const body = (await response.json()) as ErrorResponse;
  assert.equal(typeof body.error.message, "string");
  return [response.status, body.error.code];
}

/** fetch refuses to send a forged Host header, so these requests use the raw client. */
function rawGet(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    httpRequest({ host: "127.0.0.1", port, path, headers }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    })
      .on("error", reject)
      .end();
  });
}

test("health reports readiness without a key and without touching the model", async (t) => {
  const bridge = await startBridge(t);
  const response = await fetch(`${bridge.url}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok", copilot: "ready", service: "handy-copilot-bridge" });
  assert.equal(bridge.sdk.sessions.length, 0);
});

test("health returns 503 while Copilot is unavailable", async (t) => {
  const sdk = new FakeSdk();
  sdk.startError = new Error("runtime missing");
  const bridge = await startBridge(t, { sdk });
  const response = await fetch(`${bridge.url}/health`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    status: "unavailable",
    copilot: "disconnected",
    service: "handy-copilot-bridge",
  });
  assert.deepEqual(await errorOf(await bridge.chat(dictation())), [503, "copilot_unavailable"]);
});

test("requires the bridge API key for every /v1 endpoint", async (t) => {
  const bridge = await startBridge(t);
  const attempts: Record<string, string>[] = [
    {},
    { Authorization: "Bearer wrong-key-wrong-key-wrong-key-wrong-key" },
    { Authorization: API_KEY },
    { Authorization: `Basic ${API_KEY}` },
  ];
  for (const headers of attempts) {
    for (const [path, method] of [["/v1/models", "GET"], ["/v1/chat/completions", "POST"], ["/v1/unknown", "GET"]] as const) {
      const response = await fetch(`${bridge.url}${path}`, { method, headers });
      assert.deepEqual(await errorOf(response), [401, "invalid_api_key"], `${method} ${path}`);
      assert.equal(response.headers.get("www-authenticate"), "Bearer");
    }
  }
  assert.equal(bridge.sdk.sessions.length, 0);
});

test("lists the models Copilot offers to the account", async (t) => {
  const bridge = await startBridge(t);
  const response = await bridge.call("/v1/models");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    object: "list",
    data: [
      { id: "claude-haiku-5.5", object: "model", created: 0, owned_by: "github-copilot" },
      { id: "gpt-6-luna", object: "model", created: 0, owned_by: "github-copilot" },
    ],
  });
});

test("returns the model's text for a Handy dictation", async (t) => {
  const bridge = await startBridge(t);
  bridge.sdk.respond = async () => reply("I sent you the file yesterday.");

  const response = await bridge.chat(dictation(), {
    headers: { "User-Agent": "Handy/1.0 (+https://github.com/cjpais/Handy)", "X-Title": "Handy" },
  });
  const body = (await response.json()) as {
    object: string;
    model: string;
    choices: { index: number; message: { role: string; content: string }; finish_reason: string }[];
  };

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal(body.object, "chat.completion");
  assert.equal(body.model, "claude-haiku-5.5");
  assert.deepEqual(body.choices, [
    { index: 0, message: { role: "assistant", content: "I sent you the file yesterday." }, finish_reason: "stop" },
  ]);
  assert.deepEqual(bridge.sdk.sessions[0]?.prompts, ["I have sent you the file yesterday."]);
});

test("rejects invalid requests before they reach Copilot", async (t) => {
  const bridge = await startBridge(t);
  assert.deepEqual(await errorOf(await bridge.chat("{not json")), [400, "invalid_json"]);
  assert.deepEqual(await errorOf(await bridge.chat("")), [400, "invalid_json"]);
  assert.deepEqual(await errorOf(await bridge.chat({ ...dictation(), stream: true })), [400, "streaming_not_supported"]);
  assert.deepEqual(await errorOf(await bridge.chat({ model: "claude-haiku-5.5" })), [400, "invalid_request"]);
  assert.deepEqual(await errorOf(await bridge.chat(dictation("text", "no-such-model"))), [404, "model_not_found"]);
  assert.deepEqual(await errorOf(await bridge.chat(dictation("x".repeat(5_000)))), [413, "request_too_large"]);
  assert.equal(bridge.sdk.sessions.length, 0);
});

test("answers unknown endpoints and wrong methods", async (t) => {
  const bridge = await startBridge(t);
  assert.deepEqual(await errorOf(await bridge.call("/v1/embeddings", { method: "POST" })), [404, "not_found"]);
  assert.deepEqual(await errorOf(await fetch(`${bridge.url}/`)), [404, "not_found"]);
  const wrongMethod = await bridge.call("/v1/chat/completions");
  assert.deepEqual(await errorOf(wrongMethod), [405, "method_not_allowed"]);
  assert.equal(wrongMethod.headers.get("allow"), "POST");
});

test("refuses browser-originated and non-local requests", async (t) => {
  const bridge = await startBridge(t);
  const authorization = { Authorization: `Bearer ${API_KEY}` };
  assert.equal(await rawGet(bridge.port, "/v1/models", { ...authorization, Origin: "https://example.com" }), 403);
  assert.equal(await rawGet(bridge.port, "/v1/models", { ...authorization, Host: "attacker.example" }), 403);
  assert.equal(await rawGet(bridge.port, "/v1/models", { ...authorization, Host: `localhost:${bridge.port}` }), 200);
});

test("rejects requests beyond the concurrency limit instead of queueing them", async (t) => {
  const bridge = await startBridge(t);
  const gate = Promise.withResolvers<ReturnType<typeof reply>>();
  bridge.sdk.respond = () => gate.promise;

  const first = bridge.chat(dictation("first"));
  await waitFor(() => bridge.sdk.sessions[0]?.prompts.length === 1, "first request in flight");
  const second = await bridge.chat(dictation("second"));
  assert.deepEqual(await errorOf(second), [429, "too_many_requests"]);
  assert.equal(second.headers.get("retry-after"), "1");

  gate.resolve(reply("first done"));
  assert.equal((await first).status, 200);
  bridge.sdk.respond = async () => reply("third done");
  assert.equal((await bridge.chat(dictation("third"))).status, 200);
  assert.equal(bridge.sdk.sessions.length, 2);
});

test("returns 504 at the deadline, cancels inference and discards the session", async (t) => {
  const bridge = await startBridge(t, { config: { requestTimeoutMs: 60 } });
  bridge.sdk.respond = () => new Promise(() => {});

  const response = await bridge.chat(dictation());
  assert.equal(response.status, 504);
  assert.deepEqual(await response.json(), {
    error: { message: "Copilot request timed out.", type: "server_error", code: "timeout" },
  });
  await waitFor(() => bridge.sdk.deleted.length === 1, "session deleted");
  assert.ok(bridge.sdk.sessions[0]?.aborted);

  bridge.sdk.respond = async () => reply("recovered");
  assert.equal((await bridge.chat(dictation())).status, 200);
});

test("cancels inference when the client disconnects", async (t) => {
  const bridge = await startBridge(t);
  bridge.sdk.respond = () => new Promise(() => {});
  const client = new AbortController();

  const pending = bridge.chat(dictation(), { signal: client.signal });
  await waitFor(() => bridge.sdk.sessions[0]?.prompts.length === 1, "prompt submitted");
  client.abort();
  await assert.rejects(pending);

  await waitFor(() => bridge.sdk.deleted.length === 1, "session deleted");
  assert.ok(bridge.sdk.sessions[0]?.aborted);
  assert.ok(bridge.lines.some((line) => /Request 1 cancelled \| category=client_closed/.test(line)));
});

test("passes Copilot quota and upstream failures on with the documented status", async (t) => {
  const bridge = await startBridge(t);
  bridge.sdk.respond = async () => {
    throw sessionError({ errorType: "quota", statusCode: 402, message: "monthly quota used up" });
  };
  const quota = await bridge.chat(dictation());
  const body = (await quota.json()) as ErrorResponse;
  assert.equal(quota.status, 429);
  assert.equal(body.error.code, "insufficient_quota");
  assert.match(body.error.message, /monthly quota used up/);

  bridge.sdk.respond = async () => reply("");
  assert.deepEqual(await errorOf(await bridge.chat(dictation())), [502, "empty_response"]);
});

test("logs timings and outcomes but never keys, transcripts or model output", async (t) => {
  const bridge = await startBridge(t);
  const transcript = "PRIVATE-TRANSCRIPT-7731";
  const output = "PRIVATE-MODEL-OUTPUT-4402";
  const wrongKey = "PRIVATE-WRONG-KEY-9918-PRIVATE-WRONG-KEY";

  bridge.sdk.respond = async () => reply(output);
  await bridge.chat(dictation(transcript));
  await bridge.chat(`{"model": "claude-haiku-5.5", "messages": [{"role": "user", "content": "${transcript}`);
  await bridge.chat({ model: "claude-haiku-5.5", messages: [{ role: transcript, content: transcript }] });
  await bridge.chat(dictation(transcript), { headers: { Authorization: `Bearer ${wrongKey}` } });
  bridge.sdk.respond = async () => {
    throw new Error("unexpected internal failure");
  };
  await bridge.chat(dictation(transcript));
  await bridge.call(`/v1/unknown?api_key=${wrongKey}`);

  const log = bridge.lines.join("\n");
  assert.match(log, /\[INFO\] Request 1 started \| model=claude-haiku-5\.5/);
  assert.match(log, /\[INFO\] Request 1 completed \| duration=\d+ms session=\d+ms inference=\d+ms effort=low finish=stop/);
  assert.match(log, /\[WARN\] Request 2 failed \| status=400 category=invalid_json/);
  assert.match(log, /\[WARN\] Request rejected \| status=401 category=invalid_api_key/);
  assert.match(log, /\[WARN\] Request rejected \| status=404 category=not_found method=GET path=\/v1\/unknown$/m);
  for (const [name, secret] of Object.entries({ "API key": API_KEY, "attempted key": wrongKey, transcript, output })) {
    assert.ok(!log.includes(secret), `${name} leaked into the log`);
  }
});
