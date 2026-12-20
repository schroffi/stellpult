#!/usr/bin/env bash
# Installer für das Verbindungsprogramm (Linux und macOS).
# Aus dem npm-Paket läuft er als `stellpult setup` (STELLPULT_PKG gesetzt: nichts kopieren, nichts nachladen);
# aus dem Repo als ./install.sh (kopiert nach ~/.local/share/claude-voice/connector und holt die Pakete).
#
#   ./install.sh                         koppelt den Rechner per QR-Code mit der App, fragt Claude-API-Schlüssel
#                                        und Projektordner ab
#   ./install.sh --pair                  Rechner neu koppeln (neuer Hub-Schlüssel per QR-Code)
#   ./install.sh --key                   Hub-Schlüssel von Hand eingeben statt QR-Code
#   ./install.sh --project ~/shop=Shop   Projekt hinzufügen (mehrfach möglich), ohne nachzufragen
#   ./install.sh --hub wss://…/channel   andere Hub-Adresse
#   ./install.sh --no-service            nur einrichten, keinen Hintergrunddienst anlegen
#   ./install.sh --uninstall             Dienst und Programm entfernen (Konfiguration und Schlüssel bleiben)
#   ./install.sh --restart               nur den Hintergrunddienst neu starten
#
# Ohne Rückfrage: Schlüssel aus VOICE_CHANNEL_KEY und ANTHROPIC_API_KEY. Schlüssel landen nur in
# Dateien mit Rechten 600 unter ~/.config/claude-voice, nie in der Konfiguration oder im Protokoll.
set -euo pipefail
umask 077

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_MODE=0
if [ -n "${STELLPULT_PKG:-}" ]; then PKG_MODE=1; APP="$STELLPULT_PKG"
else APP="${XDG_DATA_HOME:-$HOME/.local/share}/claude-voice/connector"; fi
CONF_DIR="$HOME/.config/claude-voice"
CONF="$CONF_DIR/connector.json"
KEY="$CONF_DIR/key"
API_KEY="$CONF_DIR/anthropic.key"
NAME="claude-voice-connector"
LABEL="eu.devtool.voice.connector"
OS="$(uname -s)"

say() { printf '%s\n' "$*"; }
die() { printf 'Fehler: %s\n' "$*" >&2; exit 1; }
ask() { local v; read -r -p "$1" v </dev/tty; printf '%s' "$v"; }
ask_secret() { local v; read -r -s -p "$1" v </dev/tty; printf '\n' >/dev/tty; printf '%s' "$v"; }

HUB="" SERVICE=1 UNINSTALL=0 PAIR=0 MANUAL=0 RESTART=0
PROJECTS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --hub) HUB="${2:?}"; shift 2 ;;
    --project) PROJECTS+=("${2:?}"); shift 2 ;;
    --no-service) SERVICE=0; shift ;;
    --pair) PAIR=1; shift ;;
    --key) MANUAL=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --restart) RESTART=1; shift ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) die "unbekannte Option $1" ;;
  esac
done

unit_file() {
  if [ "$(id -u)" = 0 ]; then echo "/etc/systemd/system/$NAME.service"; else echo "$HOME/.config/systemd/user/$NAME.service"; fi
}
sctl() { if [ "$(id -u)" = 0 ]; then systemctl "$@"; else systemctl --user "$@"; fi; }
plist() { echo "$HOME/Library/LaunchAgents/$LABEL.plist"; }

remove_service() {
  if [ "$OS" = Darwin ]; then
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$(plist)"
  elif command -v systemctl >/dev/null; then
    sctl disable --now "$NAME" 2>/dev/null || true
    rm -f "$(unit_file)"
    sctl daemon-reload 2>/dev/null || true
  fi
}

# Der frühere Aufruf aus ~/.local/bin; aus dem npm-Paket kommt `stellpult` von npm selbst.
OUR_BIN="$HOME/.local/bin/stellpult"
remove_old_bin() {
  rm -f "$HOME/.local/bin/claude-voice-resume"
  if [ -f "$OUR_BIN" ] && grep -q 'dieselbe Sitzung im Terminal und über die Stimme' "$OUR_BIN"; then rm -f "$OUR_BIN"; fi
}

if [ "$UNINSTALL" = 1 ]; then
  remove_service
  remove_old_bin
  if [ "${STELLPULT_NPM:-}" = 1 ]; then
    say "Dienst entfernt. Das Programm selbst: npm uninstall -g stellpult"
  else
    rm -rf "$APP"
  fi
  say "Konfiguration und Schlüssel liegen noch in $CONF_DIR (bei Bedarf selbst löschen)."
  exit 0
fi

if [ "$RESTART" = 1 ]; then
  if [ "$OS" = Darwin ]; then launchctl kickstart -k "gui/$(id -u)/$LABEL"
  else sctl restart "$NAME"; fi
  say "Dienst neu gestartet."
  exit 0
fi

# --- Voraussetzungen ---------------------------------------------------------
NODE="$(command -v node || true)"
[ -n "$NODE" ] || die "Node.js fehlt (Version 24 oder neuer: https://nodejs.org)"
MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
[ "$MAJOR" -ge 24 ] || die "Node.js $MAJOR ist zu alt, nötig ist 24 oder neuer"
command -v npm >/dev/null || die "npm fehlt"

# --- Programm ------------------------------------------------------------------
# Claude selbst steckt in einem optionalen Paket je System (z. B. claude-agent-sdk-linux-x64). Scheitert
# dessen Download, meldet npm das nicht – erst die Sitzung bricht ab. Darum prüfen.
native_ok() {
  compgen -G "$APP/node_modules/@anthropic-ai/claude-agent-sdk-*" >/dev/null ||
    compgen -G "$(dirname "$APP")/@anthropic-ai/claude-agent-sdk-*" >/dev/null
}
if [ "$PKG_MODE" = 1 ]; then
  ENTRY="${STELLPULT_ENTRY:-$APP/dist/cli.js}"
  native_ok || die "Claude-Programmteil für $(uname -s)/$(uname -m) fehlt – bitte noch einmal: npm install -g stellpult"
else
  say "Installiere nach $APP …"
  mkdir -p "$APP"
  rm -rf "$APP/src"
  cp -R "$SRC/src" "$SRC/package.json" "$SRC/package-lock.json" "$SRC/install.sh" "$APP/"
  npm_install() { (cd "$APP" && npm ci --omit=dev --no-audit --no-fund --loglevel=error --update-notifier=false >/dev/null); }
  npm_install
  if ! native_ok; then
    say "Claude-Programmteil fehlt, lade erneut …"
    npm_install
    native_ok || die "Claude-Programmteil für $(uname -s)/$(uname -m) ließ sich nicht laden (Netz prüfen und erneut versuchen)"
  fi
  ENTRY="$APP/src/cli.ts"
fi
CFG=("$NODE" "$ENTRY" _config "$CONF")

# --- Schlüssel ----------------------------------------------------------------
mkdir -p "$CONF_DIR"
chmod 700 "$CONF_DIR"
write_secret() { # Datei, Wert
  printf '%s\n' "$2" >"$1.tmp" && chmod 600 "$1.tmp" && mv "$1.tmp" "$1"
}
if [ -n "${VOICE_CHANNEL_KEY:-}" ]; then
  write_secret "$KEY" "$VOICE_CHANNEL_KEY"
elif [ "$MANUAL" = 1 ] && { [ ! -s "$KEY" ] || [ "$PAIR" = 1 ]; }; then
  k="$(ask_secret 'Hub-Schlüssel: ')"
  [ -n "$k" ] || die "kein Hub-Schlüssel eingegeben"
  write_secret "$KEY" "$k"
elif [ ! -s "$KEY" ] || [ "$PAIR" = 1 ]; then
  pair_hub="$HUB"
  [ -n "$pair_hub" ] || pair_hub="$("$NODE" -e 'try{process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).hub||"")}catch{}' "$CONF")"
  "$NODE" "$ENTRY" _pair "$KEY" ${pair_hub:+"$pair_hub"} || die "Kopplung nicht abgeschlossen (erneut mit --pair, oder Schlüssel von Hand: --key)"
fi
if [ -n "${ANTHROPIC_API_KEY:-}" ]; then
  write_secret "$API_KEY" "$ANTHROPIC_API_KEY"
elif [ ! -s "$API_KEY" ]; then
  say "Den Claude-API-Schlüssel legst du in der Claude Console an (console.anthropic.com → API Keys)."
  k="$(ask_secret 'Claude-API-Schlüssel: ')"
  [ -n "$k" ] || die "kein API-Schlüssel eingegeben"
  case "$k" in sk-ant-*) ;; *) say "Hinweis: Der Schlüssel beginnt nicht mit sk-ant- – bitte prüfen." ;; esac
  write_secret "$API_KEY" "$k"
fi

# --- Konfiguration --------------------------------------------------------------
if [ -n "$HUB" ]; then "${CFG[@]}" hub "$HUB" >/dev/null
elif [ ! -f "$CONF" ]; then "${CFG[@]}" hub "wss://voice.dev-tool.eu/channel" >/dev/null
fi
for p in "${PROJECTS[@]+"${PROJECTS[@]}"}"; do
  dir="${p%%=*}"; name=""
  [ "$dir" != "$p" ] && name="${p#*=}"
  "${CFG[@]}" add "${dir/#\~/$HOME}" "$name"
done
if [ ${#PROJECTS[@]} -eq 0 ] && [ -z "$("${CFG[@]}" list)" ]; then
  say "Welche Projektordner sollen per Sprache erreichbar sein? (leer lassen = fertig)"
  while :; do
    dir="$(ask 'Projektordner: ')"
    [ -n "$dir" ] || break
    dir="${dir/#\~/$HOME}"
    name="$(ask "Name zum Ansprechen [$(basename "$dir")]: ")"
    "${CFG[@]}" add "$dir" "$name" || true
  done
fi
[ -n "$("${CFG[@]}" list)" ] || die "kein Projekt eingetragen – erneut mit --project <ordner> aufrufen"

# --- Befehl für das Terminal ---------------------------------------------------------------
# `stellpult` startet Claude Code im Projekt mit der Sitzung der Stimme und gibt sie bei Gesprochenem an die
# Stimme ab (src/terminal.ts). Ersetzt das frühere claude-voice-resume (Abzweigung statt derselben Sitzung).
if [ "${STELLPULT_NPM:-}" = 1 ]; then
  remove_old_bin # sonst verdeckt der alte Aufruf den von npm
else
  mkdir -p "$(dirname "$OUR_BIN")"
  cat >"$OUR_BIN" <<EOF
#!/bin/sh
# Claude Code im Sprach-Projekt des aktuellen Ordners – dieselbe Sitzung im Terminal und über die Stimme.
exec "$NODE" "$ENTRY" "\$@"
EOF
  chmod 755 "$OUR_BIN"
  rm -f "$HOME/.local/bin/claude-voice-resume"
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) say "Hinweis: ~/.local/bin ist nicht im PATH – den Befehl mit ~/.local/bin/stellpult aufrufen." ;;
  esac
fi

# --- Hintergrunddienst --------------------------------------------------------------
if [ "$SERVICE" = 0 ]; then
  say "Fertig. Starten mit: $NODE $ENTRY connector"
  exit 0
fi
PATH_LINE="$(dirname "$NODE"):/usr/local/bin:/usr/bin:/bin"
if [ "$OS" = Darwin ]; then
  mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  cat >"$(plist)" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$ENTRY</string><string>connector</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$PATH_LINE</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/$NAME.log</string>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/$NAME.log</string>
</dict></plist>
EOF
  chmod 644 "$(plist)"
  launchctl bootstrap "gui/$(id -u)" "$(plist)"
  say "Fertig. Der Dienst läuft und startet bei jeder Anmeldung mit."
  say "Protokoll: tail -f ~/Library/Logs/$NAME.log"
else
  command -v systemctl >/dev/null || die "kein systemd gefunden – mit --no-service einrichten und selbst starten"
  mkdir -p "$(dirname "$(unit_file)")"
  if [ "$(id -u)" = 0 ]; then TARGET=multi-user.target; else TARGET=default.target; fi
  cat >"$(unit_file)" <<EOF
[Unit]
Description=Stellpult: Verbindungsprogramm (Claude-Sitzungen am Hub)
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=$NODE $ENTRY connector
Environment=HOME=$HOME
Environment=PATH=$PATH_LINE
Restart=always
RestartSec=5

[Install]
WantedBy=$TARGET
EOF
  chmod 644 "$(unit_file)"
  sctl daemon-reload
  sctl enable "$NAME" >/dev/null 2>&1
  sctl restart "$NAME"
  say "Fertig. Der Dienst läuft und startet mit dem Rechner."
  if [ "$(id -u)" = 0 ]; then
    say "Protokoll: journalctl -u $NAME -f"
  else
    say "Protokoll: journalctl --user -u $NAME -f"
    if command -v loginctl >/dev/null && [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != yes ]; then
      say "Damit er auch ohne Anmeldung läuft: loginctl enable-linger $USER"
    fi
  fi
fi
