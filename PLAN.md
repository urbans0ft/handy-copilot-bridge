# Implementation Plan: Handy–Copilot HTTP Bridge

## 1. Objective

Build a lightweight, persistent localhost HTTP server that exposes an OpenAI-compatible API to Handy and forwards transcription post-processing requests to GitHub Copilot through the Copilot SDK.

The application must:

- Reuse a single Copilot runtime across requests.
- Create an independent session for each dictation.
- Support model selection directly from Handy.
- Use the existing Copilot subscription and authentication.
- Run independently of VS Code.
- Preserve Handy’s existing prompt configuration.
- Require no modifications to Handy.

## 2. Target environment

| Component | Specification |
|---|---|
| Operating system | Windows x64 |
| Runtime | Node.js 26.15.1, already installed |
| Language | TypeScript |
| SDK | `@microsoft/copilot-sdk` |
| Copilot CLI | `C:\path\to\copilot.exe` |
| Installed CLI version | 1.0.129 |
| Handy version | 0.10.3 |
| Server address | `127.0.0.1` |
| Server port | `8081` |
| API format | OpenAI Chat Completions |
| Request timeout | 45 seconds |

Port `8080` must remain available for other local servers, such as llama.cpp.

## 3. Architecture

```text
┌──────────────────────────────┐
│            Handy             │
│                              │
│ Speech-to-text               │
│ Post-processing prompt       │
│ Model selection              │
└──────────────┬───────────────┘
               │ HTTP
               ▼
┌──────────────────────────────┐
│     Handy–Copilot Bridge     │
│      127.0.0.1:8081          │
│                              │
│ Authentication               │
│ Request validation           │
│ Model discovery              │
│ Response conversion          │
│ Session management           │
└──────────────┬───────────────┘
               │ Copilot SDK
               ▼
┌──────────────────────────────┐
│ Persistent Copilot Runtime   │
│                              │
│ One runtime                  │
│ One session per dictation    │
└──────────────┬───────────────┘
               │
               ▼
┌──────────────────────────────┐
│    GitHub Copilot Models     │
└──────────────────────────────┘
```

## 4. Implementation steps

### Step 1 — Verify prerequisites and SDK compatibility

- [x] Verify Node.js and npm availability.
- [x] Verify the installed Copilot executable and version.
- [x] Verify that the user is authenticated with GitHub Copilot.
- [x] Check the latest stable Copilot SDK documentation.
- [x] Verify compatibility between the SDK and the portable CLI.
- [x] Verify that the SDK can retrieve available language models.
- [x] Execute a minimal test prompt and retrieve its response.
- [x] Confirm that multiple sessions can use the same runtime.

If the portable CLI is incompatible, use the SDK's compatible bundled runtime and document the decision.

**Acceptance criterion:** Two independent test prompts succeed without restarting the Copilot runtime.

### Step 2 — Initialize the project

Create a TypeScript application named `handy-copilot-bridge` within the current workspace, also
called `handy-copilot-bridge`.

Use a minimal project structure:

```text
handy-copilot-bridge\ # workspace folder
├── src\
│   ├── index.ts
│   ├── config.ts
│   ├── server.ts
│   ├── copilot.ts
│   └── openai.ts
├── tests\
├── .env.example
├── .gitignore
├── package.json
├── tsconfig.json
├── start.cmd
└── README.md
```

Requirements:

- Enable strict TypeScript checking.
- Prefer Node.js built-in functionality where practical.
- Minimize external dependencies.
- Pin compatible dependency versions.
- Provide npm commands for development, building, testing, and starting.

### Step 3 — Implement configuration

Support configuration through environment variables.

Example:

```dotenv
HOST=127.0.0.1
PORT=8081

COPILOT_CLI_PATH=C:\path\to\copilot.exe

BRIDGE_API_KEY=replace-with-generated-secret

REQUEST_TIMEOUT_MS=45000
MAX_CONCURRENT_REQUESTS=1
LOG_LEVEL=info
```

Requirements:

- [x] Validate configuration at startup.
- [x] Reject invalid configuration with actionable errors.
- [x] Require a nonempty, randomly generated bridge API key.
- [x] Do not expose the server outside localhost.
- [x] Do not commit credentials.
- [x] Use the existing Copilot authentication mechanism.

### Step 4 — Implement persistent Copilot runtime management

Create a dedicated Copilot service responsible for the SDK lifecycle.

- [x] Initialize one `CopilotClient` during application startup.
- [x] Start the runtime once.
- [x] Communicate with the runtime through stdio.
- [x] Verify authentication and runtime readiness.
- [x] Reuse the client across all incoming HTTP requests.
- [x] Detect runtime disconnections.
- [x] Implement controlled recovery if the runtime crashes.
- [x] Stop the runtime gracefully during application shutdown.

**Important:** Never execute a separate `copilot -p` command for each request.

### Step 5 — Implement isolated transcription sessions

For every incoming transcription request:

1. Validate the requested model.
2. Create a new Copilot session using the existing client.
3. Configure the requested model.
4. Disable all agent tools.
5. Disable memory, workspace instructions, and unnecessary extensions.
6. Submit Handy's post-processing prompt and transcript.
7. Wait for the complete response.
8. Extract the assistant's final text.
9. Dispose of the session and remove its persisted state where supported.
10. Keep the underlying runtime running.

Configure the session for text transformation rather than software engineering assistance.

The model must not have permission to:

- Execute shell commands.
- Read or modify local files.
- Access external tools or MCP servers.
- Perform actions described inside a transcript.
- Request interactive user confirmation.

**Acceptance criterion:** A subsequent dictation must have no knowledge of previous dictations.

### Step 6 — Implement the health endpoint

#### `GET /health`

Return HTTP `200` when the bridge and Copilot runtime are ready.

```json
{
  "status": "ok",
  "copilot": "ready"
}
```

Return HTTP `503` when the runtime is unavailable.

```json
{
  "status": "unavailable",
  "copilot": "disconnected"
}
```

The health check must not generate a language model request or consume inference credits.

### Step 7 — Implement dynamic model discovery

#### `GET /v1/models`

Retrieve available models through the Copilot SDK.

- [x] Use the authenticated user's available models.
- [x] Respect subscription and organization restrictions.
- [x] Exclude unavailable or incompatible models.
- [x] Cache results briefly to avoid unnecessary requests.
- [x] Support refreshing the model list from Handy.
- [x] Do not hardcode the available model catalog.

Return an OpenAI-compatible response.

Example:

```json
{
  "object": "list",
  "data": [
    {
      "id": "claude-haiku-5.5",
      "object": "model",
      "created": 0,
      "owned_by": "github-copilot"
    }
  ]
}
```

The model identifiers must correspond to actual models available through the SDK.

**Acceptance criterion:** Clicking the refresh button in Handy populates its model dropdown.

### Step 8 — Implement the chat completions endpoint

#### `POST /v1/chat/completions`

Accept OpenAI-compatible requests from Handy.

Example request:

```json
{
  "model": "claude-haiku-5.5",
  "messages": [
    {
      "role": "user",
      "content": "Correct the following transcript: I have sent you the file yesterday."
    }
  ],
  "stream": false
}
```

Requirements:

- [x] Validate the JSON request.
- [x] Validate the model identifier.
- [x] Support text-based system and user messages.
- [x] Preserve message order and content.
- [x] Accept Handy's optional reasoning parameters where compatible.
- [x] Support non-streaming responses.
- [x] Reject unsupported streaming requests explicitly.
- [x] Forward the request to an isolated Copilot session.
- [x] Return an OpenAI-compatible response.

Example response:

```json
{
  "id": "chatcmpl-123456",
  "object": "chat.completion",
  "created": 1798416000,
  "model": "claude-haiku-4.5",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": "I sent you the file yesterday."
      },
      "finish_reason": "stop"
    }
  ]
}
```

The most important response property for Handy is:

```text
choices[0].message.content
```

Do not hardcode the transcription cleanup prompt into the bridge. Handy already substitutes `${output}` with the actual transcription before sending the request.

### Step 9 — Implement authentication and security

- [x] Accept bearer-token authentication through the `Authorization` header.
- [x] Use a dedicated bridge API key.
- [x] Never require Handy to receive GitHub credentials.
- [x] Bind exclusively to localhost.
- [x] Reject unauthorized requests.
- [x] Restrict request body size.
- [x] Disable unnecessary cross-origin access.
- [x] Treat transcript content as untrusted text.
- [x] Never log API keys, transcripts, or model responses.
- [x] Verify the SDK's session storage and retention behavior.

The bridge API key must be independent of GitHub Copilot authentication.

### Step 10 — Implement error handling and timeouts

Return appropriate HTTP status codes.

| Status | Meaning |
|---|---|
| `400` | Invalid request |
| `401` | Invalid bridge API key |
| `404` | Unknown model or endpoint |
| `413` | Request too large |
| `429` | Too many requests or quota exceeded |
| `500` | Internal bridge error |
| `502` | Invalid or failed Copilot response |
| `503` | Copilot runtime unavailable |
| `504` | Request timeout |

Use an OpenAI-compatible error format:

```json
{
  "error": {
    "message": "Copilot request timed out.",
    "type": "server_error",
    "code": "timeout"
  }
}
```

Additional requirements:

- Enforce a 45-second total request deadline.
- Cancel ongoing inference when the deadline expires or the client disconnects.
- Always clean up failed sessions.
- Never return error descriptions as successful transcription results.
- Never silently switch to another model.
- Avoid automatic inference retries that could consume additional credits.

### Step 11 — Implement logging and performance monitoring

Log operational information only.

Example:

```text
[INFO] Server listening on 127.0.0.1:8081
[INFO] Copilot runtime connected
[INFO] Available models: 12
[INFO] Request 42 started | model=claude-haiku-4.5
[INFO] Request 42 completed | duration=1240ms
```

Record:

- Runtime startup duration.
- Model discovery duration.
- Session creation duration.
- Inference duration.
- Total request duration.
- Error category.
- Runtime restart count.

Do not record actual transcription content.

### Step 12 — Implement automated tests

#### Unit tests

- [x] Configuration validation.
- [x] API key authentication.
- [x] Request validation.
- [x] Model selection.
- [x] OpenAI response formatting.
- [x] Error handling.
- [x] Timeout handling.
- [x] Session cleanup.

#### Integration tests

- [x] Runtime starts successfully.
- [x] Available models can be retrieved.
- [x] A transcription request returns corrected text.
- [x] Multiple requests reuse the same runtime.
- [x] Sessions remain independent.
- [x] Runtime recovery works after an unexpected termination.
- [x] Invalid models produce appropriate errors.
- [x] Transcripts containing instructions cannot trigger tool execution.

Use a mocked SDK for automated tests by default. Make live Copilot tests explicitly opt-in to avoid unnecessary usage charges.

### Step 13 — Verify integration with Handy

Configure Handy as follows:

| Setting | Value |
|---|---|
| Provider | Custom |
| API Format | OpenAI Compatible |
| Base URL | `http://127.0.0.1:8081/v1` |
| API Key | Generated bridge API key |
| Model | Select from the refreshed list |
| Prompt | Existing custom transcription prompt |

Test the following scenarios:

#### Grammar correction

**Input:**
```text
I have sent you the file yesterday.
```

**Expected output:**
```text
I sent you the file yesterday.
```

#### Self-correction

**Input:**
```text
Hash after submitting. The other way around,
hash before submitting.
```

**Expected output:**
```text
Hash before submitting.
```

#### Numbered lists and symbols

**Input:**
```text
First, use the decision date. Second, update
submit minus ADR to normalize line endings.
```

**Expected output:**
```text
1. Use the decision date.
2. Update submit-ADR to normalize line endings.
```

#### Preservation of instructions

**Input:**
```text
Can you explain how this works? Answer short.
```

**Expected output:**
```text
Can you explain how this works? Answer short.
```

Evaluate these as model-quality tests rather than deterministic API tests.

### Step 14 — Implement convenient Windows startup

- [x] Provide a `start.cmd` launcher.
- [x] Support launching from any working directory.
- [x] Prevent duplicate server instances.
- [x] Display clear startup diagnostics.
- [x] Support graceful shutdown with `Ctrl+C`.
- [x] Document optional automatic startup at Windows login.

Do not install a Windows service or modify startup settings automatically.

### Step 15 — Write documentation

Create a README covering:

- Prerequisites.
- Installation.
- Copilot authentication.
- Configuration.
- Starting and stopping the bridge.
- Handy configuration.
- Model selection.
- Troubleshooting.
- Privacy and data retention.
- Copilot usage limits and billing.
- Switching back to llama.cpp.

## 5. Out of scope for version 1

- Graphical user interface.
- Docker deployment.
- Remote network access.
- Multi-user support.
- Streaming responses.
- Conversation history.
- Automatic model switching.
- Automatic fallback to llama.cpp.
- VS Code extension development.
- Modification of Handy's source code.

## 6. Definition of done

The implementation is complete when:

- [x] The bridge starts using a single command.
- [x] Only one persistent Copilot runtime is required.
- [ ] VS Code does not need to be running.
- [ ] Handy can dynamically retrieve available models.
- [ ] Handy can switch between supported models without restarting the bridge.
- [x] At least ten consecutive dictations succeed without restarting the runtime.
- [x] No conversation context leaks between dictations.
- [x] Agent tools are unavailable during transcription processing.
- [x] Errors and timeouts are handled correctly.
- [x] No sensitive transcription content is written to bridge logs.
- [x] The application shuts down without leaving orphaned processes.
- [x] All automated tests pass.
- [x] Installation and usage are documented.

## 7. Reference documentation

The implementing agent should consult these sources before implementation:

- [Microsoft Copilot SDK](https://github.com/microsoft/copilot-sdk)
- [Node.js SDK documentation](https://github.com/microsoft/copilot-sdk/tree/main/nodejs)
- [Copilot SDK authentication](https://docs.github.com/en/copilot/how-tos/copilot-sdk/auth/authenticate)
- [Copilot SDK local CLI setup](https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/local-cli)
- [Copilot SDK backend services](https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/backend-services)
- [Handy source code](https://github.com/cjpais/Handy)
- [Handy LLM client implementation](https://github.com/cjpais/Handy/blob/v0.10.3/src-tauri/src/llm_client.rs)
- [Handy post-processing implementation](https://github.com/cjpais/Handy/blob/v0.10.3/src-tauri/src/actions.rs)

**Implementation priority:** Establish a working SDK proof of concept first. Only implement the HTTP bridge after confirming that authentication, model discovery, isolated sessions, and persistent runtime reuse work correctly.