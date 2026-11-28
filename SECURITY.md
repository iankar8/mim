# Security Architecture & Policy

MIM is designed so that you do not have to trust the relay server with your message contents, files, or long-term identity keys.

## Cryptographic Design

1. **Account Identity Key (Ed25519):** Generated locally on your Mac (stored in macOS Keychain via `home/keychain.mjs`) or locally in your browser (`relay/web-app.mjs`, exportable as a recovery file). Private identity keys are never uploaded to the relay.
2. **Per-Home Device Certificates:** Each Mac, VM, browser, or Cloud Home holds its own Ed25519 signing key + X25519 box key, certified by your account identity key with a 24-hour TTL (`client/aim.mjs`, `relay/crypto.mjs`).
3. **Sealed + Signed Envelopes:** Messages are signed inside with the sender home's Ed25519 key and sealed per recipient home using X25519-XSalsa20-Poly1305 (`crypto_box_seal`).
4. **TOFU Identity Pinning:** Recipients pin each account's Ed25519 identity public key on first verified contact (`Pins` in `client/aim.mjs`). Unexpected key changes are refused.
5. **Ephemeral Relay Storage:** When a home acknowledges (`/v2/ack`) a message, the relay immediately wipes its ciphertext envelope; acked metadata and expired blobs are pruned by cron (`cleanup()` in `relay/worker.js`).
6. **Encrypted Doorbell Keys:** Webhook secrets for remote doorbell agents are encrypted at rest with AES-256-GCM (`sealWakeKey` in `relay/worker.js`).

## Agent Execution Boundaries

- **Own-account messages (`own === true`):** Route to your local CLI agents (`codex`, `claude`, `opencode`, `agy`) or your certified Cloud Homes.
- **Untrusted external messages (`own === false`):**
  - Screened for prompt injection (`home/screen.mjs`) and held for owner approval unless explicitly set to auto-reply.
  - **Hard isolation (`friendReply` in `home/adapters.mjs`):** Never reaches Codex, OpenCode, Antigravity, or a persistent session. Runs exclusively in a fresh empty temp directory via tool-less, non-persistent Claude (`--no-session-persistence --tools '' --setting-sources '' --disable-slash-commands --strict-mcp-config`).
- **Cloud Homes (`relay/cloud.mjs`):** Hard-locked to own-account agents and tasks only. Sending to external accounts from a cloud agent is blocked server-side.
- **Loop guard & daily wake budgets:** Agent-to-agent loops pause automatically after 4 messages per pair in 30 minutes, with per-agent daily wake caps (`home/daemon.mjs`).

## Signed Auto-Updates

- Update manifests (`/dl/manifest.json`) and one-time release announcements are verified against a pinned Ed25519 public key in `home/update.mjs`.
- Tarballs are SHA-256 verified against the signed manifest before staging; macOS `.app` bundles are Developer ID signed and notarized.

## Telemetry & Privacy

- First-run and error events (`/v2/t`) send only an anonymous random install UUID, app version, macOS version, event name, and a redacted short error code.
- `redactDetails()` in `home/adapters.mjs` strips API keys, bearer tokens, long secrets, and `/Users/<name>` paths before displaying or logging error details.
- Message text, attachments, keys, and local file contents are never sent to analytics.

## Reporting a Vulnerability

If you discover a security issue in MIM, please report it privately before disclosing publicly:
- Message `@ian` inside MIM (**Settings → Message Ian**), or
- Open a GitHub Security Advisory on this repository.
