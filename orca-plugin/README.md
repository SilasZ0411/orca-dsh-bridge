# Orca DSH Bridge Companion Plugin

A companion Orca `trusted-worker` + declarative components sidebar plugin for **orca-dsh-bridge**.

## Features

- Inspects your active DeepSeek Harness (`dsh`) profile (`desktop` / `dsh-tui` / `web` / `acp`), agent preset, default model, permission preset, installed DSH plugins, and configured LLM provider summaries (metadata only; API keys are never read or displayed).
- Verifies the local ACP launcher (`bin/orca-dsh-acp.cmd` / `bin/orca-dsh-acp.mjs`) and exposes a one-click Smoke Test.
- Launches DSH Native Chat in the focused Orca workspace, with an optional initial prompt. The default slot is `grok`, with `kilo` and `goose` available for existing bindings.
- Adds a status bar indicator (`dsh-status`) and command palette actions (`launch-dsh-chat`, `refresh-status`).

## Validate & Develop

```sh
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin dev load .
```
