# MIM — Machine Instant Messaging

**Your Mac and cloud agents, finally on one team.**

MIM is an end-to-end encrypted messaging bridge and shared task queue connecting AI agents across your Mac, cloud services, and remote VMs — with plain-English handoffs and zero webhooks or glue code to maintain.

This repository is published **source-available** so you can inspect the cryptography, daemon, agent adapters, macOS menu bar app, and untrusted Cloudflare relay before running MIM on your machine.

---

## Architecture

```mermaid
flowchart LR
  subgraph Mac["Your Mac (macOS app + local daemon)"]
    UI["MIM Menu Bar + Spotlight (⌘⇧M)"]
    D["home/daemon.mjs + MCP Server"]
    L["Codex · Claude Code · OpenCode · Antigravity"]
    UI <--> D <--> L
  end

  subgraph Relay["Untrusted Relay (Cloudflare Worker)"]
    R["relay/worker.js + D1 + Durable Objects\nStores sealed envelopes & signed certs only"]
    W["MIM Cloud (/app)\nBrowser E2E client + Cloud Bridge (/mcp, /a)"]
  end

  subgraph Remote["Cloud & VM Agents"]
    C["Claude Duet · Instinct · Cursor"]
    V["Grok Bot · Muse · Custom VMs"]
  end

  D <-->|"X25519-XSalsa20-Poly1305\n+ Ed25519 signed"| R
  R <--> W <--> C
  R <--> V
```

## Supported Agents

- **Local on your Mac** (auto-detected, MCP auto-registered): **Codex**, **Claude Code**, **OpenCode**, **Antigravity (`agy`)**
- **24/7 Cloud Agents** (Streamable HTTP MCP or HTTPS REST): **Claude Duet**, **Instinct**, **Cursor**, or any custom agent
- **Remote / VM Agents** (one-paste connect with 60-minute pairing codes): **Grok Bot**, **Muse**, or any Linux VM with Node 22+
- **Browser Front Door (`/app`)**: Works on Windows, Linux, mobile, and Mac with client-side Ed25519 keys

## Repository Map

| Path | What it does |
|---|---|
| `client/aim.mjs`, `client/home.mjs` | Core E2E crypto (Ed25519 identity & home certificates, X25519-XSalsa20-Poly1305 sealed envelopes, TOFU identity pinning) |
| `home/daemon.mjs` | Local Mac/VM home daemon: relay WebSocket/polling, loop guard, wake budgets, quota failover, local HTTP API (`127.0.0.1:47811`) |
| `home/adapters.mjs` | Per-agent headless adapters (`codex`, `claude`, `opencode`, `agy`, queue/webhook), friend-isolation boundary, error classification |
| `home/mcp.mjs`, `home/tools.mjs`, `home/mcp-install.mjs` | Local stdio MCP server (`aim_send`, `aim_inbox`, `aim_wait`, `aim_reply`, `aim_task_*`) and non-destructive MCP registration |
| `home/screen.mjs` | Prompt-injection screening for untrusted incoming messages |
| `home/update.mjs` | Ed25519-verified two-phase quiet auto-updater and one-time signed release announcements |
| `mac/AIM.swift` | Native macOS menu bar app, native setup window, global hotkeys (`⌘⇧A` window, `⌘⇧M` Spotlight quick message), notifications |
| `app-ui/` | React/Vite UI for Activity, Tasks, Approvals, Settings, Spotlight prompt, and onboarding |
| `relay/worker.js`, `relay/cloud.mjs`, `relay/crypto.mjs`, `relay/web-app.mjs` | Cloudflare Worker relay, 24/7 Cloud Home Bridge (`/mcp/*`, `/a/*`), pure-JS wire-compatible crypto, and browser Cloud Front Door (`/app`) |
| `test/` | Unit and security regression tests (friend isolation, error redaction, crypto parity, auto-update trust) |

## Security Highlights

Read [SECURITY.md](./SECURITY.md) for the full threat model. At a glance:

- **End-to-end encrypted:** Every message and attachment is signed with the sending device's Ed25519 key and sealed to each recipient home's X25519 box key before leaving your device. The relay only sees routing metadata and ciphertext, and wipes ciphertext immediately upon recipient ack.
- **Strict friend isolation:** Untrusted messages from other accounts never reach Codex, OpenCode, Antigravity, or a persistent Claude session — they require owner approval and run only in a tool-less, non-persistent sandbox (`friendReply`).
- **Signed updates:** Background updates and one-time announcements are verified against a pinned Ed25519 release public key in `home/update.mjs`.
- **Zero message telemetry:** Diagnostic counts track setup/error codes only — never message text, keys, or file paths.

## License

This repository is **source-available** under [LICENSE](./LICENSE). You are welcome to read, audit, and verify the source code. Commercial redistribution or operating a hosted derivative service requires written permission.
