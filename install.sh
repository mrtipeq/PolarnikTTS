#!/usr/bin/env bash
# Installs the PolarnikTTS engine server on Linux/macOS.
#   ./install.sh                         # base + edge-tts + piper + offline translator
#   EXTRAS=edge,piper,chatterbox ./install.sh   # GPU engines go to isolated envs (server/envs/<engine>)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER="$ROOT/server"
EXTRAS="${EXTRAS:-edge,piper,offline}"
CUDA="${CUDA:-}"
PY="${PYTHON:-}"
OS="$(uname -s)"

pyver() { "$1" -c 'import sys;print(sys.version_info[0]*100+sys.version_info[1])' 2>/dev/null || echo 0; }

download() {   # download URL to stdout
  if command -v curl >/dev/null 2>&1; then curl -fsSL "$1"
  elif command -v wget >/dev/null 2>&1; then wget -qO- "$1"
  else echo "Install curl or wget first" >&2; return 1; fi
}

# A private Python 3.12 inside $ROOT/tools, provisioned with uv (https://github.com/astral-sh/uv):
# used when the system has no suitable Python, only a too new one, or one without the venv
# module (Debian/Ubuntu without python3-venv). Nothing is installed system-wide, no sudo.
# Prints the path of the Python executable.
private_python() {
  local tools="$ROOT/tools" uv target
  if command -v uv >/dev/null 2>&1; then uv="$(command -v uv)"; else uv="$tools/uv/uv"; fi
  if [ ! -x "$uv" ]; then
    case "$OS-$(uname -m)" in
      Darwin-arm64) target=aarch64-apple-darwin ;;
      Darwin-x86_64) target=x86_64-apple-darwin ;;
      Linux-x86_64) target=x86_64-unknown-linux-gnu ;;
      Linux-aarch64|Linux-arm64) target=aarch64-unknown-linux-gnu ;;
      *) echo "No ready-made uv for $OS $(uname -m)" >&2; return 1 ;;
    esac
    echo "Downloading uv to get a private Python 3.12 (into $tools)" >&2
    mkdir -p "$tools/uv"
    download "https://github.com/astral-sh/uv/releases/latest/download/uv-$target.tar.gz" \
      | tar -xz -C "$tools/uv" --strip-components=1 || return 1
  fi
  export UV_PYTHON_INSTALL_DIR="$tools/python" UV_CACHE_DIR="$tools/uv-cache"
  echo "Installing Python 3.12 into $UV_PYTHON_INSTALL_DIR (about 30 MB)" >&2
  "$uv" python install 3.12 >&2 || return 1
  "$uv" python find 3.12
}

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
if [ -n "$PY" ] && [ "$(pyver "$PY")" -ge 314 ] && [ -z "${PYTHON:-}" ]; then
  # only a brand-new Python: some engines (Piper) have no packages for it yet
  echo "Found only Python $(( $(pyver "$PY") / 100 )).$(( $(pyver "$PY") % 100 )) - getting a private Python 3.12 instead"
  PRIV="$(private_python || true)"
  [ -n "$PRIV" ] && PY="$PRIV"
fi
if [ -z "$PY" ]; then
  echo "Python 3.10 or newer was not found - getting a private Python 3.12"
  PY="$(private_python || true)"
fi
if [ -z "$PY" ]; then
  echo "Python 3.10 or newer was not found and could not be downloaded."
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
# An existing virtualenv is kept (updates are quick) unless it is broken, was made by a too new
# Python (e.g. a failed attempt with 3.15) or another Python was asked for explicitly (PYTHON=...)
if [ -e "$VENV" ]; then
  VV="$(pyver "$VENV/bin/python")"
  if [ "$VV" -lt 310 ] || { [ "$VV" -ge 314 ] && [ "$PYV" -lt 314 ]; } || { [ -n "${PYTHON:-}" ] && [ "$VV" != "$PYV" ]; }; then
    echo "Rebuilding $VENV for Python $((PYV / 100)).$((PYV % 100))"
    rm -rf "$VENV"
  fi
fi
if [ ! -x "$VENV/bin/python" ]; then
  rm -rf "$VENV"
  if ! "$PY" -m venv "$VENV" 2>/dev/null; then
    # e.g. Debian/Ubuntu without python3-venv: use a private Python instead of asking for sudo
    rm -rf "$VENV"
    echo "This Python cannot create virtual environments (venv module missing) - getting a private Python 3.12"
    PY="$(private_python || true)"
    if [ -z "$PY" ] || ! "$PY" -m venv "$VENV"; then
      echo
      echo "Could not create a Python virtual environment."
      echo "  Ubuntu / Debian / Mint:  sudo apt install python3-venv"
      echo "Install it and run the installer again."
      exit 1
    fi
    PYV="$(pyver "$PY")"
  fi
fi
VPY="$VENV/bin/python"
"$VPY" -m pip install --upgrade pip wheel >/dev/null

HEAVY=""
LIGHT=""
OFFLINE=""
for x in $(echo "$EXTRAS" | tr ',' ' '); do
  case "$x" in
    chatterbox|xtts) HEAVY="$HEAVY $x" ;;
    offline) OFFLINE=1 ;;                 # optional, installed separately below
    all) LIGHT="$LIGHT,edge,piper"; OFFLINE=1 ;;
    *) LIGHT="$LIGHT,$x" ;;
  esac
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

if [ -n "$OFFLINE" ]; then
  echo "Installing the offline translator (works without internet, keys or limits)"
  if "$VPY" -m pip install -e "$SERVER[offline]"; then
    (cd "$SERVER" && "$VPY" scripts/download_models.py offline en pl) \
      || echo "WARNING: the offline model was not downloaded now - it will be fetched on first use."
  else
    echo "WARNING: the offline translator could not be installed on this system - everything else works."
  fi
fi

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
  # Chrome was never started yet: register for it anyway, it reads the file on its first start
  if [ "$OS" = "Darwin" ]; then d="$HOME/Library/Application Support/Google/Chrome"; else d="$HOME/.config/google-chrome"; fi
  mkdir -p "$d/NativeMessagingHosts"
  sed -e "s|__HOST_PATH__|$HOST_SH|" -e "s|__EXTENSION_ID__|$EXT_ID|" "$ROOT/host/pl.polarnik.launcher.json.template" \
    > "$d/NativeMessagingHosts/pl.polarnik.launcher.json"
  echo "Registered native messaging host in $d (Chrome has not been started yet)"
  echo "(Chromium from Snap or Flatpak cannot start the server by itself - use Google Chrome,"
  echo " or start the server with ./run_server.sh.)"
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

STORE_URL="https://chromewebstore.google.com/detail/gocceeipamkkjphdecegbhbghhogeidb"
health() { download "http://127.0.0.1:8765/health" 2>/dev/null | grep -q PolarnikTTS; }

echo
if [ -n "${POLARNIK_ONECLICK:-}" ]; then
  # one-line install (install-linux.sh): start the server now and open the extension's store page
  if ! health; then
    echo "Starting the server..."
    # detached, in its own session, with no inherited file descriptors (so neither this terminal
    # nor a "curl | bash" pipe stays attached to it)
    "$VPY" - "$SERVER" <<'PYSTART'
import subprocess, sys
server = sys.argv[1]
subprocess.Popen([sys.executable, "-m", "polarnik_server", "--config", server + "/config.yaml"], cwd=server,
                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                 start_new_session=True, close_fds=True)
PYSTART
    for _ in $(seq 1 80); do health && break; sleep 0.75; done
  fi
  if health; then echo "Server running on http://127.0.0.1:8765"
  else echo "The server did not answer yet - the extension can start it later (log: $SERVER/logs/server.log)"; fi
  echo
  echo "PolarnikTTS is installed."
  echo "Last step: add the extension to Chrome - its Chrome Web Store page opens now (click 'Add to Chrome')."
  echo "If Chrome was already open, restart it once so it finds the launcher."
  if [ -z "${POLARNIK_NO_BROWSER:-}" ]; then
    if [ "$OS" = "Darwin" ]; then open -a "Google Chrome" "$STORE_URL" 2>/dev/null || open "$STORE_URL" 2>/dev/null || true
    else (google-chrome "$STORE_URL" >/dev/null 2>&1 & ) 2>/dev/null || xdg-open "$STORE_URL" >/dev/null 2>&1 || true; fi
  fi
else
  echo "Done. Start the server with: ./run_server.sh"
  echo "Then install PolarnikTTS from the Chrome Web Store (or load extension/ unpacked) and restart Chrome."
fi
[ -z "$NO_PIPER" ] || echo "(Piper offline voices were skipped on this system - see the note above.)"
