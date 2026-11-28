#!/bin/sh
# MIM installer for macOS.  Usage:
#   First Mac:  curl -fsSL __RELAY__/install.sh | sh -s -- --handle <your-handle> --invite AIM-XXXX-XXXX
#   Second Mac: curl -fsSL __RELAY__/install.sh | sh -s -- --handle <your-handle> --pair --machine mini
# Installs to ~/.aim2-app, starts the MIM home as a login service, and adds the MIM menu bar app.
set -eu
umask 077
RELAY="__RELAY__"; HANDLE=""; INVITE=""; PAIR=""; MACHINE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --handle) [ $# -ge 2 ] || { echo "Missing value for --handle"; exit 2; }; HANDLE="$2"; shift 2;;
    --invite) [ $# -ge 2 ] || { echo "Missing value for --invite"; exit 2; }; INVITE="$2"; shift 2;;
    --pair) PAIR="1"; shift 1;;
    --machine) [ $# -ge 2 ] || { echo "Missing value for --machine"; exit 2; }; MACHINE="$2"; shift 2;;
    *) echo "Unknown option $1"; exit 2;;
  esac
done
say() { printf '%s\n' "$*"; }
[ "$(uname -s)" = "Darwin" ] || { say "This installer is for macOS."; exit 1; }
HANDLE="$(printf '%s' "$HANDLE" | sed 's/^@//' | tr '[:upper:]' '[:lower:]')"
INVITE="$(printf '%s' "$INVITE" | tr -d ' \t\r\n' | tr '[:lower:]' '[:upper:]')"
MACHINE="$(printf '%s' "$MACHINE" | tr -d ' \t\r\n' | tr '[:upper:]' '[:lower:]')"
ROOT="${AIM_INSTALL_ROOT:-$HOME}"; APP="$ROOT/.aim2-app"; DATA="${AIM_HOME_DIR:-$ROOT/.aim2}"; NS="${AIM_KEY_NS:-mac}"; PORT="${AIM_PORT:-47811}"
NODE="$(command -v node || true)"
if [ -z "$NODE" ] || [ "$("$NODE" -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then say "MIM needs Node 22 or newer. Install it with:  brew install node   (or from nodejs.org), then run this again."; exit 1; fi
if [ ! -f "$DATA/secrets-installed" ] && [ -z "$HANDLE" ]; then say "First install needs your handle (--handle <your-handle> --invite AIM-XXXX-XXXX, or --handle <your-handle> --pair --machine mini for a second Mac)."; exit 2; fi
if [ -n "$HANDLE" ] && ! printf '%s' "$HANDLE" | grep -Eq '^[a-z0-9_]{3,30}$'; then say "Handle must be 3 to 30 lowercase letters, numbers or underscores."; exit 2; fi
case "$HANDLE" in yourname|username|yourhandle|handle|example|your_name|myhandle|placeholder) say "Pick your own handle — '$HANDLE' is just an example."; exit 2;; esac
if [ -n "$INVITE" ] && ! printf '%s' "$INVITE" | grep -Eq '^AIM-[A-Z0-9]{4}-[A-Z0-9]{4}$'; then say "Invite codes look like AIM-XXXX-XXXX."; exit 2; fi
if [ -n "$MACHINE" ] && ! printf '%s' "$MACHINE" | grep -Eq '^[a-z0-9]{2,10}$'; then say "Machine name must be 2 to 10 lowercase letters or numbers (e.g. mini, studio, air)."; exit 2; fi
if [ -n "$PAIR" ] && [ -z "$MACHINE" ]; then MACHINE="mac2"; fi
PREFIX="${MACHINE:+${MACHINE}_}"
mkdir -p "$APP" "$DATA"; chmod 700 "$DATA"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
say "Downloading AIM..."
curl -fsSL "$RELAY/dl/aim2-mac.tgz" -o "$TMP/aim.tgz"; curl -fsSL "$RELAY/dl/aim2-mac.sha256" -o "$TMP/aim.sha256"
GOT="$(shasum -a 256 "$TMP/aim.tgz" | cut -d' ' -f1)"; [ "$GOT" = "$(tr -d ' \n' < "$TMP/aim.sha256")" ] || { say "Download did not match its checksum. Stopping."; exit 1; }
tar -xzf "$TMP/aim.tgz" -C "$APP"
# Agents found on this Mac (check PATH plus common app bundles, Claude Desktop, IDE extensions, and user bins)
AGENTS="${AIM_AGENTS:-}"
EXTRA_CLAUDE=""
for d in "$HOME/Library/Application Support/Claude/claude-code"/*/*/claude.app/Contents/MacOS "$HOME/Library/Application Support/Claude/claude-code"/*/claude.app/Contents/MacOS "$HOME/Library/Application Support/Claude/claude-code"/* "$HOME/.vscode/extensions"/anthropic.claude-code-*/resources/native-binary "$HOME/.cursor/extensions"/anthropic.claude-code-*/resources/native-binary; do
  [ -x "$d/claude" ] && EXTRA_CLAUDE="$d"
done
if [ -z "$AGENTS" ]; then
  SEARCH_PATH="$PATH:$HOME/.opencode/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.npm-global/bin:$HOME/.bun/bin:$HOME/.claude/local:$HOME/.claude/local/node_modules/.bin:$HOME/.local/share/mise/shims:$HOME/.nodenv/shims:/Applications/Codex.app/Contents/Resources:/Applications/Claude.app/Contents/Resources:/Applications/OpenCode.app/Contents/MacOS:/Applications/OpenCode.app/Contents/Resources${EXTRA_CLAUDE:+:$EXTRA_CLAUDE}"
  A=""
  PATH="$SEARCH_PATH" command -v codex >/dev/null 2>&1 && A="codex"
  PATH="$SEARCH_PATH" command -v claude >/dev/null 2>&1 && A="${A:+$A,}claude"
  PATH="$SEARCH_PATH" command -v opencode >/dev/null 2>&1 && A="${A:+$A,}opencode"
  PATH="$SEARCH_PATH" command -v agy >/dev/null 2>&1 && A="${A:+$A,}agy"
  AGENTS="$A"
fi
[ -n "$AGENTS" ] || { say "I did not find Codex, Claude Code, OpenCode, or Antigravity on this Mac. Install one, then run this again."; exit 1; }
if [ -n "$PREFIX" ]; then
  AGENTS="$(printf '%s' "$AGENTS" | tr ',' '\n' | sed "s/^/$PREFIX/" | paste -sd, -)"
fi
say "Agents on this Mac: $AGENTS"
PATHV="$HOME/.opencode/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$(dirname "$NODE")${EXTRA_CLAUDE:+:$EXTRA_CLAUDE}:/usr/bin:/bin:/usr/sbin"
BASE_ENVV="AIM_AGENTS=$AGENTS AIM_HOME_DIR=$DATA AIM_KEY_NS=$NS AIM_PORT=$PORT AIM_RELAY=$RELAY AIM_UI_DIR=$APP/ui"
[ -n "$PREFIX" ] && BASE_ENVV="$BASE_ENVV AIM_AGENT_PREFIX=$PREFIX"
ENVV="$BASE_ENVV"
[ -n "$HANDLE" ] && ENVV="$ENVV AIM_HANDLE=$HANDLE"; [ -n "$INVITE" ] && ENVV="$ENVV AIM_INVITE=$INVITE"; [ -n "$PAIR" ] && ENVV="$ENVV AIM_PAIR_ONLY=1"
write_plist() {
  PLIST="$HOME/Library/LaunchAgents/com.aim2.home.plist"; mkdir -p "$HOME/Library/LaunchAgents"
  { echo '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>'
    echo "<key>Label</key><string>com.aim2.home</string><key>ProgramArguments</key><array><string>$NODE</string><string>$APP/aim2-home.mjs</string></array><key>WorkingDirectory</key><string>$APP</string>"
    echo "<key>EnvironmentVariables</key><dict><key>PATH</key><string>$PATHV</string><key>HOME</key><string>$HOME</string>"
    for kv in $1; do echo "<key>${kv%%=*}</key><string>${kv#*=}</string>"; done
    echo "</dict><key>Umask</key><integer>63</integer><key>KeepAlive</key><true/><key>RunAtLoad</key><true/><key>StandardOutPath</key><string>$DATA/daemon.out</string><key>StandardErrorPath</key><string>$DATA/daemon.err</string></dict></plist>"; } > "$PLIST"
}
rm -f "$DATA/pairing-code.txt"
if [ "${AIM_NO_LAUNCHD:-}" = "1" ]; then
  # Run directly (used by tests and for debugging).
  [ -f "$DATA/daemon.pid" ] && kill "$(cat "$DATA/daemon.pid")" 2>/dev/null && sleep 1 || true; rm -f "$DATA/api.json"
  cd "$APP"; env $ENVV PATH="$PATHV" nohup "$NODE" aim2-home.mjs > "$DATA/daemon.out" 2> "$DATA/daemon.err" < /dev/null &
  echo $! > "$DATA/daemon.pid"; cd - >/dev/null
else
  write_plist "$ENVV"
  launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true; launchctl bootstrap "gui/$(id -u)" "$PLIST"
fi
if [ -n "$PAIR" ]; then
  say "Requesting pairing code for @$HANDLE..."
  CODE=""; i=0
  while [ $i -lt 30 ]; do
    [ -f "$DATA/api.json" ] && break
    if [ -f "$DATA/pairing-code.txt" ]; then CODE="$(tr -d ' \r\n' < "$DATA/pairing-code.txt")"; [ -n "$CODE" ] && break; fi
    i=$((i+1)); sleep 1
  done
  if [ -n "$CODE" ] && [ ! -f "$DATA/api.json" ]; then
    say ""
    say "  Pairing code:  $CODE"
    say ""
    say "Approve on your primary Mac by running:"
    say "  node ~/.aim2-app/aim2-home.mjs approve $CODE"
    say "(or in MIM Cloud: $RELAY/app -> Mac & Key -> Pair a Mac)"
    say "Waiting up to 10 minutes for approval..."
    i=0; while [ $i -lt 600 ]; do [ -f "$DATA/api.json" ] && break; i=$((i+1)); sleep 1; done
  fi
else
  say "Starting MIM..."; i=0; while [ $i -lt 40 ]; do [ -f "$DATA/api.json" ] && break; i=$((i+1)); sleep 1; done
fi
if [ ! -f "$DATA/api.json" ]; then say "MIM did not finish starting. Details:"; tail -5 "$DATA/daemon.err" 2>/dev/null || true; exit 1; fi
touch "$DATA/secrets-installed"
# Invite and one-time pairing flags are single-use; scrub them from the persisted LaunchAgent plist once setup succeeds.
if [ "${AIM_NO_LAUNCHD:-}" != "1" ]; then
  if [ -n "$INVITE" ] || [ -n "$PAIR" ]; then write_plist "$BASE_ENVV"; fi
  mkdir -p "$HOME/Applications"; rm -rf "$HOME/Applications/AIM.app" 2>/dev/null || mv "$HOME/Applications/AIM.app" "$TMP/old-app"; cp -R "$APP/AIM.app" "$HOME/Applications/AIM.app"; xattr -cr "$HOME/Applications/AIM.app" 2>/dev/null || true; open "$HOME/Applications/AIM.app" || true
fi
say "MIM is running on @$HANDLE (agents: $AGENTS). Look for MIM in the menu bar."
