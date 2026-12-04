# Orca DSH Bridge Companion Plugin

A companion Orca `trusted-worker` + declarative components sidebar plugin for **orca-dsh-bridge**.

## Features

- Inspects your active DeepSeek Harness (`dsh`) profile (`desktop` / `dsh-tui` / `web` / `acp`), agent preset, default model, permission preset, installed DSH plugins, and configured LLM provider summaries (metadata only; API keys are never read or displayed).
- Smoke Test checks the active DSH profile, the local DeepSeek Harness installation, the ACP launcher version, and the Grok `models` output. It reports the discovered model count.
- Launches DSH Native Chat through Grok in the focused Orca workspace, with an optional initial prompt.
- Adds a status bar indicator (`dsh-status`) and command palette actions (`launch-dsh-chat`, `refresh-status`).

## Grok binding

In **Orca Settings → Agents → Grok → Custom Command**, enter the launcher path (`bin/orca-dsh-acp.cmd` on Windows or `bin/orca-dsh-acp.mjs` on macOS/Linux). Orca starts the launcher with `agent [--always-approve] stdio`. Set `ORCA_DSH_FAST_INIT=0` to make DSH handle discovery directly.

## Validate & Develop

```sh
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin dev load .
```
