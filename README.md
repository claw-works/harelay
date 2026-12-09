# harelay

harelay lets you control coding harnesses (Claude Code, Kiro, and similar) running on your own computer from your phone, without exposing the computer to the internet. The phone and the computer both connect outbound to a small relay. Everything they say to each other is end-to-end encrypted, so the relay, which you can host anywhere and do not need to trust, only forwards opaque ciphertext.

## Architecture

```
 phone PWA  <──── E2E encrypted ────>  agent (your computer)
     │                                      │
     └──── wss ────>   relay   <──── wss ───┘
                  (routes by device id,
                   sees only ciphertext)
```

- `packages/protocol`: crypto (Ed25519 identities, sealed boxes), message types, relay client.
- `packages/relay`: stateless `Bun.serve` WebSocket relay; authenticates devices by challenge and forwards boxes.
- `packages/agent`: runs on your computer; manages harness sessions, talks to paired phones.
- `packages/web`: the phone PWA (Preact + Vite); reuses `packages/protocol` in the browser.

## Status

The core pipeline (pairing, encrypted transport, session management, streaming, approvals) and the phone PWA (`packages/web`, Chinese UI) work end to end. Real harness adapters (Claude Code, Codex, Kiro via ACP) are registered by default; a fake demo harness is available with `HARELAY_FAKE=1`.

## Requirements

- [bun](https://bun.sh) >= 1.3.3 (runtime and package manager)

## Quick start

```sh
bun install

# 1. run a relay
bun run relay            # env: HOST (127.0.0.1), PORT (15478), STATIC_DIR (serve the PWA),
                         #      TRUST_PROXY=1 when behind a reverse proxy that sets X-Forwarded-For

# 2. on your computer
bun run agent init --relay ws://127.0.0.1:15478/ws --name mybox
bun run agent pair       # shows a one-time QR code (valid 5 minutes); confirm the device with y/N
bun run agent start      # connect to the relay and serve sessions

# manage paired phones
bun run agent peers
bun run agent unpair <id-prefix|name>
```

Agent state (identity key, config, paired peers) lives in `~/.harelay`; set `HARELAY_HOME` to use another directory. For public use put a TLS reverse proxy (Caddy, nginx) in front of the relay and use a `wss://` URL.

### `harelay` command and running in the background

```sh
(cd packages/agent && bun link)   # once: puts `harelay` on your PATH (same as `bun run agent`)

# keep the agent running after you close the terminal / SSH session
nohup harelay start > ~/harelay-agent.log 2>&1 &

tail -f ~/harelay-agent.log       # watch it
pkill -f "harelay start"          # stop it (do this before starting it again; two agents compete)
```

`harelay pair` can run while the agent is running. `nohup` doesn't survive a reboot; for that use a systemd user service or tmux.

## Real harnesses

`bun run agent start` registers `claude` (Claude Code via the Agent SDK), `codex` (`codex app-server`) and `kiro` (`kiro-cli acp`), and prints the ones that are actually available, e.g. `harnesses: claude, codex, kiro`. Set `HARELAY_FAKE=1` to also register the demo harness.

Approvals depend on each harness's own permission policy, so the phone only sees what the harness asks about:

- Claude: your Claude Code permission rules apply; tools they auto-allow never prompt.
- Codex: runs with on-request approvals and a workspace-write sandbox, so writes inside the project do not prompt; only out-of-sandbox actions and network access do.
- Kiro: per your Kiro configuration.

Add these keys to `$HARELAY_HOME/config.json` (keep the existing `relay`, `name` and `projects`). `projects` lists project paths pinned to the top of the phone's project picker. Full example:

```json
{
  "relay": "wss://relay.example.com/ws",
  "name": "mybox",
  "projects": ["/Users/me/work/app", "/Users/me/work/site"],
  "claude": { "executable": "/path/to/claude" },
  "acp": { "myagent": { "command": "my-agent", "args": ["acp"] } }
}
```

Any ACP agent can be added under `acp`; its key becomes the harness name (`claude`, `codex` and `fake` are reserved).

Real smoke test (costs a few tokens; skipped unless `HARELAY_REAL=1`, and per harness if unavailable):

```sh
HARELAY_REAL=1 bun run test packages/agent/test/real.test.ts
```

## Try the phone UI locally

Everything below binds to 127.0.0.1 only.

```sh
bun install
bun run serve            # builds the PWA and serves it from the relay at http://127.0.0.1:15478

# in another terminal
export HARELAY_HOME=$(mktemp -d)/h
bun run agent init --relay ws://127.0.0.1:15478/ws --name mybox
bun run agent pair       # open the printed http://127.0.0.1:15478/pair#… link in your browser, then confirm with y
HARELAY_FAKE=1 bun run agent start   # enables the fake demo harness ("fake")
```

In the fake harness (needs `HARELAY_FAKE=1`), any message is echoed back; `approve <command>` asks for an approval; `crash` ends the session so you can try resuming it.

For UI development with hot reload, run `bun run dev` (relay on 15478 + Vite on 5173) and pair with
`bun run agent pair --web http://127.0.0.1:5173`.

To simulate two computers, repeat the agent steps in another terminal with a different `HARELAY_HOME`.

## Testing

```sh
bun run test        # all packages
bun run typecheck
```

The `test` script sets `NO_PROXY`/`no_proxy` for `127.0.0.1,localhost`, because an HTTP proxy configured on the machine otherwise breaks loopback fetches.

## Security model

- All application messages are end-to-end encrypted between paired devices; the relay sees only ciphertext plus routing metadata (device ids, timing, sizes).
- Devices authenticate to the relay with an Ed25519 challenge; messages carry timestamps and ids and are checked for replay.
- Pairing requires the one-time token from the QR code (shown only on your computer) and an explicit y/N confirmation on that computer. Unpaired devices are ignored, and `unpair` takes effect without a restart.
- Harness trust:
  - Claude sessions load the target project's `.claude/settings*.json` (hooks and allow rules) without a trust prompt. Only start sessions in projects you trust: a cloned repo's settings can run commands without phone approval. Kiro project config carries the same class of risk.
  - Harness child processes inherit the agent's environment (they need credentials). Do not run the agent with secrets in its environment that harnesses should not see.
  - Codex runs with workspace-write: writes inside the project do not prompt. harelay refuses project directories that contain its own state directory (`$HARELAY_HOME`).
- Known limitations:
  - No forward secrecy: a leaked device key exposes traffic encrypted to it.
  - If the relay serves the PWA, you must trust the relay to serve honest code; a malicious relay could serve a PWA that leaks keys.
  - The relay can see who talks to whom and when, and can drop or delay messages.
