#!/usr/bin/env bash
# Headless Linux wrapper for WebdriverIO + @wdio/tauri-service real desktop E2E tests.
# Starts an isolated D-Bus session, Xvfb virtual display, and unlocked disposable GNOME Keyring,
# then delegates to scripts/run-desktop-e2e.mjs (which isolates profile data and optional Docker SQL).
set -euo pipefail
umask 077

if [[ "${QUERVIO_LINUX_E2E_SESSION:-}" != 1 ]]; then
  keyring_root="$(mktemp -d)"
  cleanup() {
    # The app starts the document portal over D-Bus. Its FUSE mount in the
    # runtime directory outlives the session, cannot be removed by rm and goes
    # when the portal does: until then, unmount and remove it again.
    for _ in {1..20}; do
      fusermount3 -uz "$keyring_root/runtime/doc" 2>/dev/null || true
      if rm -rf -- "$keyring_root" 2>/dev/null; then return; fi
      sleep 0.25
    done
    rm -rf -- "$keyring_root"
  }
  trap cleanup EXIT
  export GNOME_KEYRING_CONTROL="$keyring_root/keyring-control"
  export XDG_RUNTIME_DIR="$keyring_root/runtime"
  export XDG_DESKTOP_PORTAL_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../tests/native/portals" && pwd)"
  # The session has no accessibility bus: GTK would warn as it looks for one.
  export NO_AT_BRIDGE=1
  mkdir -p "$GNOME_KEYRING_CONTROL" "$XDG_RUNTIME_DIR"
  # The display first: what the session bus starts, such as the portal, needs it.
  xvfb-run -a -s '-screen 0 1600x1000x24' dbus-run-session -- \
    env QUERVIO_LINUX_E2E_SESSION=1 bash "$0" "$@"
  exit $?
fi

printf 'quervio-disposable-e2e-keyring\n' | gnome-keyring-daemon --unlock --components=secrets --control-directory="$GNOME_KEYRING_CONTROL" >/dev/null
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
exec node scripts/run-desktop-e2e.mjs "$@"
