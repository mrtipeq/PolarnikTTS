#!/usr/bin/env bash
# Installs the PolarnikTTS engine server on Linux/macOS.
#   ./install.sh                         # base + edge-tts + piper
#   EXTRAS=edge,piper,chatterbox ./install.sh   # GPU engines go to isolated envs (server/envs/<engine>)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER="$ROOT/server"
EXTRAS="${EXTRAS:-edge,piper}"
CUDA="${CUDA:-}"
PY="${PYTHON:-}"
OS="$(uname -s)"

pyver() { "$1" -c 'import sys;print(sys.version_info[0]*100+sys.version_info[1])' 2>/dev/null || echo 0; }

# Prefer a Python that every dependency has ready-made packages for (3.10-3.13). Brand-new
# releases (3.14+) often lack them for a while - e.g. onnxruntime, which Piper needs.
BREW_PREFIX=""
command -v brew >/dev/null 2>&1 && BREW_PREFIX="$(brew --prefix 2>/dev/null || true)"
if [ -z "$PY" ]; then
  for cand in python3.13 python3.12 python3.11 python3.10 \
              ${BREW_PREFIX:+"$BREW_PREFIX/bin/python3.13" "$BREW_PREFIX/bin/python3.12" "$BREW_PREFIX/opt/python@3.12/bin/python3.12"} \
              /opt/homebrew/bin/python3.12 /usr/local/bin/python3.12 /opt/homebrew/bin/python3.13 /usr/local/bin/python3.13 \
              python3 python; do
    if command -v "$cand" >/dev/null 2>&1 && [ "$(pyver "$cand")" -ge 310 ]; then PY="$cand"; break; fi
  done
fi
if [ -z "$PY" ]; then
  echo "Python 3.10 or newer was not found."
  if [ "$OS" = "Darwin" ]; then
    echo "  macOS with Homebrew:     brew install python@3.12"
    echo "  without Homebrew:        https://www.python.org/downloads/macos/ (3.12)"
  else
    echo "  Ubuntu / Debian / Mint:  sudo apt install python3 python3-venv python3-pip"
    echo "  Fedora:                  sudo dnf install python3"
    echo "  Arch / Manjaro:          sudo pacman -S python"
  fi
  echo "Install it and run the installer again."
  exit 1
fi
PYV="$(pyver "$PY")"
echo "Using Python: $PY ($((PYV / 100)).$((PYV % 100)))"
if [ "$PYV" -ge 314 ]; then
  echo "NOTE: Python $((PYV / 100)).$((PYV % 100)) is very new - some engines (Piper) may not be installable yet."
  if [ "$OS" = "Darwin" ]; then
    echo "      For all engines: brew install python@3.12  and run the installer again."
  else
    echo "      For all engines install Python 3.12 (e.g. sudo apt install python3.12-venv) and run the installer again."
  fi
fi

VENV="$SERVER/.venv"
# A virtualenv made by another Python (e.g. a failed attempt with a too new one) is rebuilt
if [ -x "$VENV/bin/python" ] && [ "$(pyver "$VENV/bin/python")" != "$PYV" ]; then
  echo "Rebuilding $VENV for Python $((PYV / 100)).$((PYV % 100))"
  rm -rf "$VENV"
fi
if [ ! -x "$VENV/bin/python" ]; then
  rm -rf "$VENV"
  if ! "$PY" -m venv "$VENV"; then
    echo
    echo "Could not create a Python virtual environment - the venv module is missing."
    echo "  Ubuntu / Debian / Mint:  sudo apt install python3-venv"
    echo "Install it and run the installer again."
    exit 1
  fi
fi
VPY="$VENV/bin/python"
"$VPY" -m pip install --upgrade pip wheel >/dev/null

HEAVY=""
LIGHT=""
for x in $(echo "$EXTRAS" | tr ',' ' '); do
  case "$x" in chatterbox|xtts) HEAVY="$HEAVY $x" ;; *) LIGHT="$LIGHT,$x" ;; esac
done
LIGHT="${LIGHT#,}"; [ -n "$LIGHT" ] || LIGHT="edge"

echo "Installing server package with extras [$LIGHT]"
NO_PIPER=""
if ! "$VPY" -m pip install -e "$SERVER[$LIGHT]"; then
  case ",$LIGHT," in
    *,piper,*|*,all,*)
      # Piper needs onnxruntime, which has no package for some platforms (Intel Macs with new
      # macOS/Python releases, very new Python versions). Everything else works without it.
      NO_PIPER=1
      LIGHT2="$(echo ",$LIGHT," | sed -e 's/,piper,/,/g' -e 's/,all,/,edge,/g' -e 's/^,//' -e 's/,$//')"
      [ -n "$LIGHT2" ] || LIGHT2="edge"
      echo
      echo "Piper (offline voices) cannot be installed on this system - continuing without it."
      echo "Microsoft Edge voices and the cloud engines work normally."
      echo "Installing server package with extras [$LIGHT2]"
      "$VPY" -m pip install -e "$SERVER[$LIGHT2]"
      ;;
    *) exit 1 ;;
  esac
fi

if [ ! -f "$SERVER/config.yaml" ]; then
  cp "$SERVER/config.example.yaml" "$SERVER/config.yaml"
  echo "Created $SERVER/config.yaml - edit it to enable engines / API keys."
fi

case "${NO_PIPER:+skip},$EXTRAS," in
  skip,*) ;;
  *,piper,*|*,all,*)
    echo "Downloading Piper Polish voices"
    (cd "$SERVER" && "$VPY" scripts/download_models.py piper)
    ;;
esac

for h in $HEAVY; do
  echo "Installing $h into its isolated environment (several GB)"
  (cd "$SERVER" && "$VPY" scripts/install_engine.py "$h")
done

# Native messaging host (lets the extension start the server on demand)
EXT_ID="$(tr -d '[:space:]' < "$ROOT/host/EXTENSION_ID")"
HOST_SH="$ROOT/host/polarnik_host.sh"
printf '#!/usr/bin/env bash\nexec "%s" -u "%s" "$@"\n' "$VPY" "$SERVER/polarnik_host.py" > "$HOST_SH"
chmod +x "$HOST_SH"
for d in "$HOME/.config/google-chrome" "$HOME/.config/chromium" "$HOME/.config/microsoft-edge" "$HOME/.config/BraveSoftware/Brave-Browser" \
         "$HOME/Library/Application Support/Google/Chrome" "$HOME/Library/Application Support/Chromium" \
         "$HOME/Library/Application Support/Microsoft Edge" "$HOME/Library/Application Support/BraveSoftware/Brave-Browser"; do
  [ -d "$d" ] || continue
  mkdir -p "$d/NativeMessagingHosts"
  sed -e "s|__HOST_PATH__|$HOST_SH|" -e "s|__EXTENSION_ID__|$EXT_ID|" "$ROOT/host/pl.polarnik.launcher.json.template" \
    > "$d/NativeMessagingHosts/pl.polarnik.launcher.json"
  echo "Registered native messaging host in $d"
  REGISTERED=1
done
if [ -z "${REGISTERED:-}" ]; then
  echo
  echo "WARNING: no Chrome / Chromium / Edge / Brave profile found - the extension"
  echo "will not be able to start the server by itself. Start Chrome once and run the installer"
  echo "again. (Chromium from Snap or Flatpak does not support this at all - use the .deb/.rpm"
  echo "Google Chrome, or start the server with ./run_server.sh.)"
fi

# Make the helper scripts and the double-click launchers usable even when the files came
# from a zip or a Windows disk that dropped the executable bits.
chmod +x "$ROOT"/*.sh "$ROOT"/*.desktop 2>/dev/null || true
if [ "$OS" = "Darwin" ]; then
  # Finder: double-clicking a .command file opens it in Terminal
  CMD="$ROOT/Start PolarnikTTS server.command"
  printf '#!/bin/bash\ncd "$(dirname "$0")" && exec ./run_server.sh\n' > "$CMD"
  chmod +x "$CMD"
  xattr -dr com.apple.quarantine "$ROOT" 2>/dev/null || true
  echo "Created \"Start PolarnikTTS server.command\" in $ROOT (double-click it in Finder)"
else
  if command -v gio >/dev/null 2>&1; then
    for f in "$ROOT"/*.desktop; do gio set "$f" metadata::trusted true 2>/dev/null || true; done
  fi
  # Menu entry "PolarnikTTS server" (applications menu / search), with absolute paths
  APPS="$HOME/.local/share/applications"
  mkdir -p "$APPS"
  cat > "$APPS/polarniktts-server.desktop" <<DESK
[Desktop Entry]
Type=Application
Version=1.0
Name=PolarnikTTS server
Comment=Runs the PolarnikTTS engine server (voice-over for YouTube)
Icon=audio-speakers
Terminal=true
Exec=bash "$ROOT/run_server.sh"
Categories=AudioVideo;Audio;
DESK
  echo "Added \"PolarnikTTS server\" to the applications menu"
fi

echo
echo "Done. Start the server with: ./run_server.sh"
echo "Then install PolarnikTTS from the Chrome Web Store (or load extension/ unpacked) and restart Chrome."
[ -z "$NO_PIPER" ] || echo "(Piper offline voices were skipped on this system - see the note above.)"
