import { randomUUID } from "node:crypto";

/** Logged when the client went away before a response could be sent; never sent on the wire. */
export const CLIENT_CLOSED_STATUS = 499;

function errorTypeForStatus(status: number): string {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 429) return "rate_limit_error";
  return status >= 500 ? "server_error" : "invalid_request_error";
}

export class BridgeError extends Error {
  readonly status: number;
  readonly code: string;
  readonly type: string;
  readonly headers: Readonly<Record<string, string>>;

  constructor(
    status: number,
    code: string,
    message: string,
    options: { headers?: Record<string, string>; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "BridgeError";
    this.status = status;
    this.code = code;
    this.type = errorTypeForStatus(status);
    this.headers = options.headers ?? {};
  }
}

/** Unexpected failures become a generic 500 so internal details never reach the client. */
export function toBridgeError(error: unknown): BridgeError {
  if (error instanceof BridgeError) return error;
  return new BridgeError(500, "internal_error", "Internal bridge error.", { cause: error });
}

export function errorBody(error: BridgeError): { error: { message: string; type: string; code: string } } {
  return { error: { message: error.message, type: error.type, code: error.code } };
}

export interface ChatCompletionInput {
  model: string;
  /** System and developer messages in request order; undefined when the request has none. */
  systemPrompt: string | undefined;
  /** User messages in request order. */
  prompt: string;
  /** Requested effort, lower-cased and not yet matched against the model. */
  reasoningEffort: string | undefined;
}

const MODEL_ID_PATTERN = /^[A-Za-z0-9._:/@-]{1,128}$/;
const MAX_MESSAGES = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(message: string, code = "invalid_request"): BridgeError {
  return new BridgeError(400, code, message);
}

function unsupported(message: string): BridgeError {
  return invalid(message, "unsupported_parameter");
}

function messageText(content: unknown, index: number): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") {
          throw unsupported(`messages[${index}].content: only text content is supported.`);
        }
        return part.text;
      })
      .join("\n");
  }
  throw invalid(`messages[${index}].content must be a string or an array of text parts.`);
}

function effortValue(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw invalid(`"${name}" must be a non-empty string.`);
  }
  return value.trim().toLowerCase();
}

/** Handy sends one of three provider-specific shapes to ask for reasoning to be skipped. */
function readReasoningEffort(body: Record<string, unknown>): string | undefined {
  const direct = effortValue(body.reasoning_effort, "reasoning_effort");
  if (direct !== undefined) return direct;
  if (isRecord(body.reasoning)) {
    const nested = effortValue(body.reasoning.effort, "reasoning.effort");
    if (nested !== undefined) return nested;
  }
  if (isRecord(body.thinking) && body.thinking.type === "disabled") return "none";
  return undefined;
}

function rejectUnsupportedParameters(body: Record<string, unknown>): void {
  if (body.stream !== undefined && body.stream !== null && typeof body.stream !== "boolean") {
    throw invalid('"stream" must be a boolean.');
  }
  if (body.stream === true) {
    throw invalid('Streaming responses are not supported. Set "stream" to false.', "streaming_not_supported");
  }
  if (body.n !== undefined && body.n !== null && body.n !== 1) {
    throw unsupported('"n" must be 1; multiple choices are not supported.');
  }
  const hasEntries = (value: unknown) => Array.isArray(value) && value.length > 0;
  if (hasEntries(body.tools) || hasEntries(body.functions)) {
    throw unsupported("Tool and function calling are not supported.");
  }
  if (body.tool_choice !== undefined && body.tool_choice !== null && body.tool_choice !== "none") {
    throw unsupported('"tool_choice" is not supported.');
  }
  const format = body.response_format;
  if (format !== undefined && format !== null && !(isRecord(format) && format.type === "text")) {
    throw unsupported('"response_format" other than text is not supported.');
  }
}

/**
 * Validates an OpenAI chat completion request. Error messages name the
 * offending field but never echo message content.
 */
export function parseChatCompletionRequest(body: unknown): ChatCompletionInput {
  if (!isRecord(body)) throw invalid("The request body must be a JSON object.");

  if (typeof body.model !== "string" || body.model.trim() === "") {
    throw invalid('"model" is required and must be a string.');
  }
  const model = body.model.trim();
  if (!MODEL_ID_PATTERN.test(model)) throw invalid('"model" is not a valid model identifier.');

  rejectUnsupportedParameters(body);

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw invalid('"messages" is required and must be a non-empty array.');
  }
  if (body.messages.length > MAX_MESSAGES) {
    throw invalid(`"messages" must not contain more than ${MAX_MESSAGES} entries.`);
  }

  const system: string[] = [];
  const user: string[] = [];
  body.messages.forEach((message: unknown, index: number) => {
    if (!isRecord(message)) throw invalid(`messages[${index}] must be an object.`);
    const text = messageText(message.content, index);
    switch (message.role) {
      case "system":
      case "developer":
        system.push(text);
        break;
      case "user":
        user.push(text);
        break;
      case "assistant":
      case "tool":
      case "function":
        throw invalid(
          `messages[${index}].role "${message.role}" is not supported. Each request is processed as an independent dictation without conversation history.`,
          "unsupported_role",
        );
      default:
        throw invalid(`messages[${index}].role must be "system" or "user".`);
    }
  });

  const prompt = user.join("\n\n");
  if (prompt.trim() === "") throw invalid('"messages" must contain a user message with text content.');
  const systemPrompt = system.join("\n\n");

  return {
    model,
    systemPrompt: systemPrompt.trim() === "" ? undefined : systemPrompt,
    prompt,
    reasoningEffort: readReasoningEffort(body),
  };
}

export interface BridgeModel {
  id: string;
  reasoningEfforts: readonly string[];
}

/** The parts of the SDK model catalog the bridge relies on. */
export interface CatalogModel {
  id: string;
  policy?: { state: string } | undefined;
  supportedReasoningEfforts?: readonly string[] | undefined;
}

/**
 * Keeps concrete models the account may use. "auto" is a router rather than
 * a model, and models whose policy is disabled or not yet accepted would fail.
 */
export function selectUsableModels(models: readonly CatalogModel[]): BridgeModel[] {
  const seen = new Set<string>();
  const usable: BridgeModel[] = [];
  for (const model of models) {
    if (typeof model.id !== "string" || model.id === "" || model.id === "auto") continue;
    if (model.policy !== undefined && model.policy.state !== "enabled") continue;
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    usable.push({ id: model.id, reasoningEfforts: [...(model.supportedReasoningEfforts ?? [])] });
  }
  return usable;
}

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * Maps a requested reasoning effort onto what the model offers: an exact
 * match when available, otherwise the nearest supported level at or above
 * the request (so "none" becomes the model's lowest level). Models without
 * configurable effort keep their default.
 */
export function resolveReasoningEffort(requested: string | undefined, model: BridgeModel): string | undefined {
  if (requested === undefined || model.reasoningEfforts.length === 0) return undefined;
  if (model.reasoningEfforts.includes(requested)) return requested;

  const rank = EFFORT_ORDER.indexOf(requested);
  if (rank === -1) {
    throw invalid(
      `Reasoning effort "${requested.slice(0, 32)}" is not supported. Use one of: ${EFFORT_ORDER.join(", ")}.`,
      "invalid_reasoning_effort",
    );
  }
  const ranked = model.reasoningEfforts
    .map((effort) => ({ effort, rank: EFFORT_ORDER.indexOf(effort) }))
    .filter((entry) => entry.rank !== -1)
    .sort((a, b) => a.rank - b.rank);
  return (ranked.find((entry) => entry.rank >= rank) ?? ranked.at(-1))?.effort;
}

export function toModelList(models: readonly BridgeModel[]) {
  return {
    object: "list",
    data: models.map((model) => ({ id: model.id, object: "model", created: 0, owned_by: "github-copilot" })),
  };
}

export type FinishReason = "stop" | "length" | "content_filter";

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
}

export function toChatCompletion(result: {
  model: string;
  content: string;
  finishReason: FinishReason;
  usage?: TokenUsage | undefined;
}) {
  return {
    id: `chatcmpl-${randomUUID().replaceAll("-", "")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: result.model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: result.content },
        finish_reason: result.finishReason,
      },
    ],
    ...(result.usage === undefined
      ? {}
      : {
          usage: {
            prompt_tokens: result.usage.promptTokens,
            completion_tokens: result.usage.completionTokens,
            total_tokens: result.usage.promptTokens + result.usage.completionTokens,
          },
        }),
  };
}
