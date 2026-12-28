# Handy–Copilot Bridge

A small HTTP server for your own machine that lets [Handy](https://github.com/cjpais/Handy) use GitHub Copilot models to post-process dictations. Handy talks to it as an OpenAI-compatible provider; the bridge forwards each request to GitHub Copilot through the [Copilot SDK](https://github.com/microsoft/copilot-sdk).

```text
Handy ──HTTP──▶ bridge (127.0.0.1:8081) ──Copilot SDK──▶ one Copilot runtime ──▶ GitHub Copilot models
```

- One Copilot runtime stays running; every dictation gets its own throwaway session.
- Uses your existing Copilot login and subscription. Handy never sees GitHub credentials.
- Runs on its own; VS Code does not need to be open.
- Handy needs no changes and keeps its own prompt.

## Quick Start

Look under **Assets** on the [GitHub Releases page](https://github.com/urbans0ft/handy-copilot-bridge/releases) for one of the portable ZIPs:

| File | Choose it if |
|---|---|
| `handy-copilot-bridge-<version>-win-x64.zip` | You want everything included. Nothing else to install. |
| `handy-copilot-bridge-<version>-win-x64-without-node.zip` | You already have Node.js 22.18 or later (x64) and want a smaller download. |

If no portable asset is listed, [build the ZIPs locally](#building-the-portable-zips). GitHub's **Code > Download ZIP** and **Source code (zip)** downloads contain source files only, not the ready-to-run bridge.

1. Check the [prerequisites](#prerequisites). If you have a portable ZIP, extract it completely to a writable folder before you start anything in it.
2. Run [`start.cmd`](./start.cmd). On first run it creates a local `.env` with a generated `BRIDGE_API_KEY`. If running from source, it also installs dependencies and builds the bridge.
3. If prompted, [sign in to GitHub](#copilot-authentication). Once you see `Ready`, enter these settings in Handy:

   | Setting | Value |
   |---|---|
   | Provider | Custom |
   | API Format | OpenAI Compatible |
   | Base URL | `http://127.0.0.1:8081/v1` |
   | API Key | The `BRIDGE_API_KEY` value from `.env` |
   | Prompt | Keep your existing prompt |

4. Refresh the model list in Handy, pick a model, and try a short dictation with post-processing enabled. If it doesn't work, see [Troubleshooting](#troubleshooting).

Handy inserts the transcript into your existing prompt; the bridge passes that message through unchanged.

## Prerequisites

- Windows x64
- Node.js 22.18 or later, x64 (not needed for the portable ZIP that includes it)
- A GitHub Copilot subscription
- Handy 0.10.3

## Manual installation

```bat
npm ci
npm run build
node dist\index.js init
```

Then run `npm start`.

## Copilot authentication

The bundled Copilot runtime reuses an existing login. If there isn't one, starting the bridge in a terminal shows a GitHub device sign-in link and a one-time code. Open the link in your browser, enter the code, and approve access. Leave the bridge window open while you sign in. The bridge checks that the saved login works before it reports `Ready`; it does not accept or store GitHub tokens itself, and it does not allow plaintext credential storage during this flow.

If sign-in did not finish, restart the bridge to try again. A non-interactive launch does not initiate sign-in. If you configured `COPILOT_CLI_PATH` to use an installed CLI instead, sign in with that CLI. Until Copilot is authenticated the bridge returns `503` and periodically checks again.

## Configuration

Settings are read from `.env` next to `start.cmd`. Environment variables take precedence over the file.

| Setting | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | Listen address. Only loopback addresses are accepted. |
| `PORT` | `8081` | Listen port. If you change it, change the base URL in Handy too. |
| `COPILOT_CLI_PATH` | not set | Copilot CLI to run. Not set means the runtime bundled with the SDK. |
| `BRIDGE_API_KEY` | none, required | Secret that Handy must send. At least 32 characters. |
| `REQUEST_TIMEOUT_MS` | `45000` | Total time allowed per request. Handy itself gives up after 60 seconds. |
| `MAX_CONCURRENT_REQUESTS` | `1` | Requests beyond this number get `429` instead of waiting. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |
| `MAX_BODY_BYTES` | `1048576` | Largest accepted request body. |
| `MODEL_CACHE_TTL_MS` | `60000` | How long the model list is cached. |

Invalid settings stop the bridge at startup with a message for each problem.

To replace the API key, open a terminal in the bridge folder and run `.\start.cmd generate-key`. Set `BRIDGE_API_KEY` in `.env` to the new value, restart the bridge, and update the key in Handy.

## Starting and stopping

Start the bridge with `start.cmd`. It can be run from any directory.

```text
[INFO] Server listening on 127.0.0.1:8081
[INFO] Copilot runtime connected | version=1.0.129 duration=162ms
[INFO] Ready. Handy base URL: http://127.0.0.1:8081/v1
[INFO] Available models: 20 | duration=733ms
```

Stop it with `Ctrl+C`. The bridge stops the Copilot runtime before it exits. If the command prompt then asks `Terminate batch job (Y/N)?`, either answer is fine.

Only one bridge can run per port. A second one reports that the bridge is already running and exits with code 2.

Other ways to run it:

| Command | Purpose |
|---|---|
| `npm start` | Run the built bridge. |
| `npm run dev` | Run from source and restart on changes. |
| `npm run build` | Compile to `dist`. Needed after changing the source. |
| `npm test` | Unit and integration tests against a fake SDK. No Copilot usage. |
| `npm run test:live` | Tests against real Copilot. Uses about 16 short requests of your quota. Set `COPILOT_CLI_PATH` in the environment to test with a specific CLI. |
| `npm run package` | Build both [portable ZIPs](#building-the-portable-zips) in `release`. |

### Building the portable ZIPs

`npm run package` creates both ZIPs in `release`. They contain the built bridge and its dependencies, including the Copilot runtime, and start with `start.cmd`; npm is not needed. `handy-copilot-bridge-<version>-win-x64.zip` also contains the Node.js that ran the build. The `-without-node` ZIP is otherwise identical and uses the Node.js on `PATH`. Settings live in `.env` inside the unzipped folder.

Build them on Windows x64 with a Node.js that has its `LICENSE` file next to `node.exe`, as in the official ZIP download.

### Releasing

Pushing a tag of the form `v<semantic version>` makes GitHub Actions or GitLab CI, depending on where you push it, build both ZIPs from that commit and publish them as a release. The version comes from the tag alone; `package.json` does not need to be edited. On GitHub, a tag with a prerelease part, such as `v1.2.0-rc.1`, is published as a prerelease.

```bat
git tag -a v1.2.0 -m "Release v1.2.0"
git push origin v1.2.0
```

GitLab needs a Windows x64 runner with the shell executor, PowerShell 7, Git, Node.js and the tag `windows-x64`. It also builds every branch push, without storing the result.

### Starting at Windows login (optional)

The bridge does not install itself. To start it at login, press `Win+R`, enter `shell:startup`, and create a shortcut to `start.cmd` in the folder that opens. Set the shortcut's *Run* property to *Minimized* if you do not want the window in the way. Delete the shortcut to undo this.

## Model selection

The refresh button in Handy loads the models that your Copilot account can currently use. The list comes from Copilot each time; nothing is hard-coded. You can switch models in Handy at any time without restarting the bridge.

Not listed:

- `auto`, because it lets Copilot pick a model per request, and the bridge never switches models on its own.
- Models that your organization has disabled or whose terms have not been accepted.

Handy asks custom providers to skip reasoning (`reasoning_effort: "none"`). The bridge passes the request on when the model supports that level and otherwise uses the model's lowest level, shown as `effort=` in the log. Sampling options such as `temperature` are accepted and ignored because Copilot does not expose them.

## API

| Endpoint | Purpose |
|---|---|
| `GET /health` | `200` when the bridge and Copilot are ready, otherwise `503`. Needs no key and never calls a model. |
| `GET /v1/models` | Models available to your account. |
| `POST /v1/chat/completions` | One dictation. Text-only `system` and `user` messages, no streaming. |

Errors use the OpenAI format: `{"error": {"message": "...", "type": "...", "code": "..."}}`.

| Status | Meaning |
|---|---|
| `400` | Invalid request, or a feature the bridge does not offer (streaming, tools, images, structured output, conversation history) |
| `401` | Missing or wrong bridge API key |
| `403` | Request did not come from a local, non-browser client |
| `404` | Unknown model or endpoint |
| `413` | Request body or prompt too large |
| `429` | Too many concurrent requests, Copilot rate limit, or Copilot quota used up |
| `500` | Bridge error |
| `502` | Copilot failed, returned nothing, or the model declined |
| `503` | Copilot runtime not available or not signed in |
| `504` | Deadline passed |

The bridge never retries a failed request and never falls back to another model. When a request fails, Handy pastes the unprocessed transcript.

## Troubleshooting

| Symptom | What to check |
|---|---|
| Handy's model list stays empty | Is the bridge running? Is the base URL `http://127.0.0.1:8081/v1`, including `/v1`? Does the API key match `.env`? A `401` line in the bridge window means the key is wrong. |
| `Copilot is not authenticated` | Follow the [sign-in instructions](#copilot-authentication). If a sign-in attempt expired or failed, restart the bridge. |
| `Copilot runtime failed to start` | Check `COPILOT_CLI_PATH`. Remove the setting to use the runtime bundled with the SDK. |
| `Port 8081 ... is in use by another application` | Stop that application or change `PORT` and the base URL in Handy. |
| `handy-copilot-bridge is already running` | Another bridge window is open. Use that one. |
| Dictations come back unprocessed | Look at the last `Request N failed` line. `category=timeout`: choose a faster model. `category=insufficient_quota` or `rate_limit_exceeded`: Copilot limits. `category=too_many_requests`: a previous dictation was still running. |
| The model answers questions instead of cleaning them up | That is decided by the prompt in Handy, not by the bridge. |
| `Copilot runtime disconnected` | The runtime crashed. The bridge restarts it; the next line should be `Copilot runtime restarted`. |

Set `LOG_LEVEL=debug` for more detail. `curl http://127.0.0.1:8081/health` shows whether Copilot is ready.

## Privacy and data retention

- **Network.** The bridge listens on loopback only and refuses any other `HOST`. It rejects requests without the API key, requests with a browser `Origin` header, and requests addressed to a non-local host name.
- **Where your text goes.** Prompt and transcript are sent to GitHub Copilot, under the terms and policies of your Copilot subscription and organization. Nothing else leaves the machine through the bridge, and per-session Copilot telemetry is turned off.
- **Bridge log.** The bridge logs timings, model IDs, status codes and error categories. It never logs API keys, transcripts or model output, and it writes no log file of its own.
- **On disk.** While a dictation is being processed, the Copilot runtime keeps the session, including the transcript, under `%USERPROFILE%\.copilot\session-state\handy-bridge-<id>`. The bridge deletes it as soon as the response is sent, typically within a second. If the bridge is killed mid-request, that folder stays until the next start, when the bridge removes all leftover `handy-bridge-*` sessions. Other Copilot sessions in that directory are never touched.
- **Runtime log.** The Copilot runtime writes its own log to `%USERPROFILE%\.copilot\logs`. The bridge starts it with log level `error`.
- **No memory.** Sessions are created with memory, cross-session search, custom instructions, skills, plugins, hooks and MCP servers turned off. A dictation cannot see earlier dictations.
- **No actions.** Sessions have no tools at all, and every permission request is refused, so text in a transcript cannot run commands, read files or reach the network. If a model tries anyway, its answer is discarded and Handy receives a `502`.

## Copilot usage limits and billing

Every dictation is one model request on your Copilot subscription, counted like a request made in Copilot Chat or the Copilot CLI. Which allowance it draws from, and how much a given model costs, depends on your plan; see [GitHub's Copilot billing documentation](https://docs.github.com/en/copilot/concepts/billing-and-usage). Lightweight models are faster and usually cheaper, which suits dictation clean-up.

`/health` and the model list do not use any model allowance. A request that fails at the deadline may still have been counted by Copilot. When your allowance or a rate limit is exhausted, the bridge answers with `429`.

## Switching back to another provider

If you already use Handy's custom provider, for example with a local llama.cpp server, note its base URL, API key and model before you switch to the bridge. To switch back, enter those values again and stop the bridge with `Ctrl+C`. The bridge never falls back to another provider automatically.

## Design notes

- **SDK mode.** The SDK's `empty` mode would disable agent features by default, but it also disables the Windows credential store and with it the existing Copilot login. The bridge therefore uses `coding-agent` mode and switches every agent feature off per session (`buildSessionConfig` in `src/copilot.ts`).
- **CLI compatibility.** Copilot SDK 2.0.16 bundles the matching runtime, version 1.0.129. The live tests pass with the bundled runtime and with a separately installed CLI 1.0.129. If you set `COPILOT_CLI_PATH` to another version, run `npm run test:live` with that path to confirm they work together.
- **Recovery.** A heartbeat checks the runtime every 10 seconds. A dead runtime is replaced, with increasing delays if it keeps failing. The request that hit the failure gets a `503`.
- **Single instance.** The bridge binds its port before it starts the runtime, so the port is the lock.

Project layout: `src/index.ts` (startup and shutdown), `src/config.ts` (settings), `src/server.ts` (HTTP), `src/copilot.ts` (runtime and sessions), `src/openai.ts` (request and response formats), `src/logger.ts`.

## License

The bridge is released under the [MIT License](./LICENSE).

The portable ZIPs also contain, under `node_modules`, the Copilot SDK with its runtime and their dependencies. The full ZIP adds Node.js (`LICENSE-node.txt`). Each of those stays under its own license.
