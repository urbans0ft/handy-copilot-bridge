import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Config } from "./config.ts";
import type { CopilotService } from "./copilot.ts";
import type { Logger } from "./logger.ts";
import {
  BridgeError,
  CLIENT_CLOSED_STATUS,
  errorBody,
  parseChatCompletionRequest,
  toBridgeError,
  toChatCompletion,
  toModelList,
} from "./openai.ts";

export const SERVICE_NAME = "handy-copilot-bridge";

export interface BridgeServer {
  readonly httpServer: Server;
  listen(): Promise<AddressInfo>;
  /** Stops accepting requests and cancels the ones in flight. */
  close(): Promise<void>;
}

const ROUTES: Readonly<Record<string, readonly string[]>> = {
  "/health": ["GET", "HEAD"],
  "/v1/models": ["GET"],
  "/v1/chat/completions": ["POST"],
};

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Guards against DNS rebinding: a browser reaching the bridge through a foreign hostname. */
function isLoopbackHostHeader(value: string | undefined): boolean {
  if (value === undefined) return false;
  const host = value.trim().toLowerCase().replace(/:\d+$/, "");
  return host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host);
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): void {
  if (res.headersSent || res.destroyed) return;
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": payload.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(payload);
}

function sendError(res: ServerResponse, error: BridgeError): void {
  sendJson(res, error.status, errorBody(error), error.headers);
}

function readBody(req: IncomingMessage, limit: number, signal: AbortSignal): Promise<Buffer> {
  const tooLarge = () =>
    new BridgeError(413, "request_too_large", `The request body exceeds the limit of ${limit} bytes.`);
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) return Promise.reject(tooLarge());

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const settle = (action: () => void) => {
      req.off("data", onData).off("end", onEnd).off("error", onError);
      signal.removeEventListener("abort", onAbort);
      action();
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) settle(() => reject(tooLarge()));
      else chunks.push(chunk);
    };
    const onEnd = () => settle(() => resolve(Buffer.concat(chunks)));
    const onError = () =>
      settle(() => reject(new BridgeError(400, "invalid_request", "The request body could not be read.")));
    const onAbort = () => settle(() => reject(signal.reason));
    req.on("data", onData).on("end", onEnd).on("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    // The parser's own message can quote the input, so it is not passed on.
    throw new BridgeError(400, "invalid_json", "The request body is not valid JSON.");
  }
}

export function createBridgeServer(deps: { config: Config; copilot: CopilotService; logger: Logger }): BridgeServer {
  const { config, copilot, logger } = deps;
  const expectedKeyDigest = sha256(config.apiKey);
  const inFlight = new Set<AbortController>();
  let activeRequests = 0;
  let requestCounter = 0;

  const isAuthorized = (req: IncomingMessage): boolean => {
    const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization?.trim() ?? "");
    return match?.[1] !== undefined && timingSafeEqual(sha256(match[1]), expectedKeyDigest);
  };

  const handleHealth = (res: ServerResponse): void => {
    const state = copilot.state;
    if (state === "ready") {
      sendJson(res, 200, { status: "ok", copilot: "ready", service: SERVICE_NAME });
    } else {
      const copilotStatus = state === "stopped" ? "disconnected" : state;
      sendJson(res, 503, { status: "unavailable", copilot: copilotStatus, service: SERVICE_NAME });
    }
  };

  const handleChatCompletion = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (activeRequests >= config.maxConcurrentRequests) {
      throw new BridgeError(
        429,
        "too_many_requests",
        `The bridge is already processing the maximum number of concurrent requests (${config.maxConcurrentRequests}). Try again shortly.`,
        { headers: { "Retry-After": "1" } },
      );
    }
    activeRequests += 1;
    const requestId = ++requestCounter;
    const startedAt = performance.now();
    const duration = () => `${Math.round(performance.now() - startedAt)}ms`;

    const controller = new AbortController();
    inFlight.add(controller);
    const deadline = setTimeout(
      () => controller.abort(new BridgeError(504, "timeout", "Copilot request timed out.")),
      config.requestTimeoutMs,
    );
    const onClose = () => {
      if (!res.writableEnded) {
        controller.abort(new BridgeError(CLIENT_CLOSED_STATUS, "client_closed", "The client closed the connection."));
      }
    };
    res.on("close", onClose);

    try {
      const input = parseChatCompletionRequest(parseJson(await readBody(req, config.maxBodyBytes, controller.signal)));
      logger.info(`Request ${requestId} started`, { model: input.model });
      const result = await copilot.complete({ ...input, requestId }, controller.signal);
      sendJson(res, 200, toChatCompletion(result));
      logger.info(`Request ${requestId} completed`, {
        duration: duration(),
        session: `${result.sessionMs}ms`,
        inference: `${result.inferenceMs}ms`,
        effort: result.reasoningEffort,
        finish: result.finishReason,
        tokens: result.usage && `${result.usage.promptTokens}/${result.usage.completionTokens}`,
      });
    } catch (error) {
      const failure = toBridgeError(error);
      if (failure.status === CLIENT_CLOSED_STATUS) {
        logger.info(`Request ${requestId} cancelled`, { category: failure.code, duration: duration() });
      } else {
        logger.warn(`Request ${requestId} failed`, {
          status: failure.status,
          category: failure.code,
          duration: duration(),
          error: failure.status === 500 && error instanceof Error ? error.name : undefined,
        });
        sendError(res, failure);
      }
    } finally {
      clearTimeout(deadline);
      res.off("close", onClose);
      inFlight.delete(controller);
      activeRequests -= 1;
    }
  };

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    const rawPath = new URL(req.url ?? "/", "http://localhost").pathname;
    const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, "") : rawPath;

    if (!isLoopbackHostHeader(req.headers.host)) {
      throw new BridgeError(403, "forbidden_host", "The bridge only answers requests addressed to localhost.");
    }
    // Handy is not a browser; a request carrying an Origin comes from a web page.
    if (req.headers.origin !== undefined) {
      throw new BridgeError(403, "origin_not_allowed", "Cross-origin requests are not allowed.");
    }

    const allowedMethods = ROUTES[path];
    if (path !== "/health" && path.startsWith("/v1/") && !isAuthorized(req)) {
      throw new BridgeError(401, "invalid_api_key", "Missing or invalid bridge API key.", {
        headers: { "WWW-Authenticate": "Bearer" },
      });
    }
    if (allowedMethods === undefined) {
      throw new BridgeError(404, "not_found", `Unknown endpoint: ${method} ${path.slice(0, 120)}`);
    }
    if (!allowedMethods.includes(method)) {
      throw new BridgeError(405, "method_not_allowed", `${method} is not allowed for ${path}.`, {
        headers: { Allow: allowedMethods.join(", ") },
      });
    }

    if (path === "/health") handleHealth(res);
    else if (path === "/v1/models") sendJson(res, 200, toModelList(await copilot.listModels()));
    else await handleChatCompletion(req, res);
  };

  const httpServer = createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      const failure = toBridgeError(error);
      logger.warn("Request rejected", {
        status: failure.status,
        category: failure.code,
        method: req.method,
        path: (req.url ?? "").split("?")[0]?.slice(0, 80),
        error: failure.status === 500 && error instanceof Error ? error.name : undefined,
      });
      sendError(res, failure);
    });
  });
  // Longer than Handy's 30 s connection-pool idle time, so a pooled connection is not closed underneath it.
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
  httpServer.requestTimeout = config.requestTimeoutMs + 30_000;

  return {
    httpServer,
    listen: () =>
      new Promise<AddressInfo>((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen({ host: config.host, port: config.port, exclusive: true }, () => {
          httpServer.off("error", reject);
          resolve(httpServer.address() as AddressInfo);
        });
      }),
    close: () =>
      new Promise<void>((resolve) => {
        if (!httpServer.listening) {
          resolve();
          return;
        }
        for (const controller of inFlight) {
          controller.abort(new BridgeError(503, "shutting_down", "The bridge is shutting down."));
        }
        const force = setTimeout(() => httpServer.closeAllConnections(), 3_000);
        httpServer.close(() => {
          clearTimeout(force);
          resolve();
        });
        httpServer.closeIdleConnections();
      }),
  };
}
