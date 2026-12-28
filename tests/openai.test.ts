import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BridgeError,
  errorBody,
  parseChatCompletionRequest,
  resolveReasoningEffort,
  selectUsableModels,
  toBridgeError,
  toChatCompletion,
  toModelList,
} from "../src/openai.ts";

function rejection(body: unknown): BridgeError {
  try {
    parseChatCompletionRequest(body);
  } catch (error) {
    assert.ok(error instanceof BridgeError);
    return error;
  }
  throw new assert.AssertionError({ message: "expected the request to be rejected" });
}

const user = (content: unknown) => ({ role: "user", content });

test("accepts the request Handy sends for a custom provider", () => {
  const prompt = "Clean this transcript:\n\nTranscript:\nI have sent you the file yesterday.";
  const input = parseChatCompletionRequest({
    model: "claude-haiku-5.5",
    messages: [user(prompt)],
    stream: false,
    reasoning_effort: "none",
  });
  assert.deepEqual(input, {
    model: "claude-haiku-5.5",
    systemPrompt: undefined,
    prompt,
    reasoningEffort: "none",
  });
});

test("keeps system and user messages separate, in order and unmodified", () => {
  const input = parseChatCompletionRequest({
    model: "gpt-6-luna",
    messages: [
      { role: "system", content: "  Rule one.  " },
      { role: "developer", content: "Rule two." },
      user([
        { type: "text", text: "first part" },
        { type: "text", text: "second part" },
      ]),
      user("  closing text\n"),
    ],
    temperature: 0.2,
    max_tokens: 500,
  });
  assert.equal(input.systemPrompt, "  Rule one.  \n\nRule two.");
  assert.equal(input.prompt, "first part\nsecond part\n\n  closing text\n");
  assert.equal(input.reasoningEffort, undefined);
});

test("understands each reasoning shape Handy can send", () => {
  const base = { model: "m", messages: [user("x")] };
  assert.equal(parseChatCompletionRequest({ ...base, reasoning_effort: "LOW" }).reasoningEffort, "low");
  assert.equal(
    parseChatCompletionRequest({ ...base, reasoning: { effort: "none", exclude: true } }).reasoningEffort,
    "none",
  );
  assert.equal(parseChatCompletionRequest({ ...base, thinking: { type: "disabled" } }).reasoningEffort, "none");
  assert.equal(rejection({ ...base, reasoning_effort: 3 }).status, 400);
});

test("rejects streaming explicitly", () => {
  const error = rejection({ model: "m", messages: [user("x")], stream: true });
  assert.equal(error.status, 400);
  assert.equal(error.code, "streaming_not_supported");
});

test("rejects malformed and unsupported requests with 400", () => {
  const valid = { model: "m", messages: [user("x")] };
  const cases: [string, unknown, string][] = [
    ["non-object body", ["x"], "invalid_request"],
    ["missing model", { messages: valid.messages }, "invalid_request"],
    ["model with illegal characters", { ...valid, model: "bad model\nname" }, "invalid_request"],
    ["missing messages", { model: "m" }, "invalid_request"],
    ["empty messages", { model: "m", messages: [] }, "invalid_request"],
    ["no user text", { model: "m", messages: [{ role: "system", content: "s" }, user("  ")] }, "invalid_request"],
    ["non-string content", { model: "m", messages: [user(42)] }, "invalid_request"],
    ["unknown role", { model: "m", messages: [{ role: "narrator", content: "x" }] }, "invalid_request"],
    ["conversation history", { model: "m", messages: [user("a"), { role: "assistant", content: "b" }] }, "unsupported_role"],
    ["image content", { model: "m", messages: [user([{ type: "image_url", image_url: {} }])] }, "unsupported_parameter"],
    ["tools", { ...valid, tools: [{ type: "function" }] }, "unsupported_parameter"],
    ["structured output", { ...valid, response_format: { type: "json_schema" } }, "unsupported_parameter"],
    ["several choices", { ...valid, n: 2 }, "unsupported_parameter"],
  ];
  for (const [name, body, code] of cases) {
    const error = rejection(body);
    assert.equal(error.status, 400, name);
    assert.equal(error.code, code, name);
  }
});

test("validation errors do not echo message content", () => {
  const secret = "PRIVATE DICTATION";
  const error = rejection({ model: "m", messages: [{ role: secret, content: secret }, user({ text: secret })] });
  assert.ok(!error.message.includes(secret));
});

test("offers only concrete models the account may use", () => {
  const models = selectUsableModels([
    { id: "auto" },
    { id: "enabled-model", policy: { state: "enabled" }, supportedReasoningEfforts: ["low", "high"] },
    { id: "no-policy-model" },
    { id: "disabled-model", policy: { state: "disabled" } },
    { id: "unconfigured-model", policy: { state: "unconfigured" } },
    { id: "enabled-model", policy: { state: "enabled" } },
  ]);
  assert.deepEqual(models, [
    { id: "enabled-model", reasoningEfforts: ["low", "high"] },
    { id: "no-policy-model", reasoningEfforts: [] },
  ]);
});

test("maps the requested reasoning effort onto what the model supports", () => {
  const anthropic = { id: "a", reasoningEfforts: ["low", "medium", "high"] };
  const openai = { id: "o", reasoningEfforts: ["none", "low", "medium"] };
  const fixed = { id: "f", reasoningEfforts: [] };

  assert.equal(resolveReasoningEffort("none", openai), "none");
  assert.equal(resolveReasoningEffort("none", anthropic), "low");
  assert.equal(resolveReasoningEffort("minimal", anthropic), "low");
  assert.equal(resolveReasoningEffort("max", anthropic), "high");
  assert.equal(resolveReasoningEffort("medium", anthropic), "medium");
  assert.equal(resolveReasoningEffort("none", fixed), undefined);
  assert.equal(resolveReasoningEffort(undefined, anthropic), undefined);
  assert.throws(
    () => resolveReasoningEffort("turbo", anthropic),
    (error: unknown) => error instanceof BridgeError && error.status === 400 && error.code === "invalid_reasoning_effort",
  );
});

test("formats a chat completion the way Handy reads it", () => {
  const completion = toChatCompletion({
    model: "claude-haiku-5.5",
    content: "I sent you the file yesterday.",
    finishReason: "stop",
    usage: { promptTokens: 185, completionTokens: 13 },
  });
  assert.match(completion.id, /^chatcmpl-[0-9a-f]{32}$/);
  assert.ok(Math.abs(completion.created - Date.now() / 1000) < 5);
  assert.deepEqual(
    { ...completion, id: "", created: 0 },
    {
      id: "",
      object: "chat.completion",
      created: 0,
      model: "claude-haiku-5.5",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "I sent you the file yesterday." },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 185, completion_tokens: 13, total_tokens: 198 },
    },
  );
  assert.ok(!("usage" in toChatCompletion({ model: "m", content: "c", finishReason: "length" })));
});

test("formats the model list in OpenAI shape", () => {
  assert.deepEqual(toModelList([{ id: "claude-haiku-5.5", reasoningEfforts: ["low"] }]), {
    object: "list",
    data: [{ id: "claude-haiku-5.5", object: "model", created: 0, owned_by: "github-copilot" }],
  });
});

test("formats errors in OpenAI shape and hides unexpected failures", () => {
  assert.deepEqual(errorBody(new BridgeError(504, "timeout", "Copilot request timed out.")), {
    error: { message: "Copilot request timed out.", type: "server_error", code: "timeout" },
  });
  assert.equal(errorBody(new BridgeError(401, "invalid_api_key", "x")).error.type, "authentication_error");
  assert.equal(errorBody(new BridgeError(404, "model_not_found", "x")).error.type, "invalid_request_error");
  assert.equal(errorBody(new BridgeError(429, "insufficient_quota", "x")).error.type, "rate_limit_error");

  const hidden = toBridgeError(new TypeError("internal detail with PRIVATE DICTATION"));
  assert.equal(hidden.status, 500);
  assert.deepEqual(errorBody(hidden).error, {
    message: "Internal bridge error.",
    type: "server_error",
    code: "internal_error",
  });
});
