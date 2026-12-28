# Changelog

All notable changes to this project will be documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0] - 2026-12-28

First stable release of Handy-Copilot Bridge for Windows x64. It lets Handy use
GitHub Copilot to clean up dictated text using your existing Handy prompt.
You need Handy, internet access, and an eligible GitHub Copilot account.

### Added

- Two portable Windows x64 downloads:
  - `handy-copilot-bridge-1.0.0-win-x64.zip` includes Node.js.
  - `handy-copilot-bridge-1.0.0-win-x64-without-node.zip` is smaller and requires
    Node.js 22.18 or later (x64) on `PATH`.
- Both downloads include the Copilot runtime. Neither requires npm, a separate
  Copilot CLI, or VS Code to be running.
- First-run GitHub sign-in from the bridge window. The bridge reuses an existing
  Copilot login when available; otherwise it shows a one-time code to enter in
  your browser. Handy uses a separate bridge key, not your GitHub credentials.
- Model selection in Handy. Refresh the model list to see what your Copilot
  account can use, and switch models without restarting the bridge.
- Separate Copilot sessions for each dictation, with tool use disabled. The
  bridge listens only on your machine, but sends your prompt and transcript to
  GitHub Copilot. If post-processing fails, Handy uses the original transcript.

To get started, extract the ZIP to a writable folder, run `start.cmd`, and follow
the [Quick Start](https://github.com/urbans0ft/handy-copilot-bridge/blob/v1.0.0/README.md#quick-start).
GitHub's **Source code (zip)** is not the ready-to-run download.

[Unreleased]: https://github.com/urbans0ft/handy-copilot-bridge/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/urbans0ft/handy-copilot-bridge/releases/tag/v1.0.0
