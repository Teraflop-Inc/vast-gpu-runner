#!/bin/bash
# vast-gpu-runner bootstrap. Runs once as the instance's onstart script.
# src/main.mjs fills the double-underscore placeholders before upload.
[ -z "${CONTAINER_API_KEY:-}" ] && [ -f /etc/environment ] && set -a && . /etc/environment && set +a
export VGR_KEY="${CONTAINER_API_KEY:-}" VGR_ID="${CONTAINER_ID:-}" VGR_JIT="${GHA_JITCONFIG:-}"
unset GHA_JITCONFIG

vgr_main() {
  set -u
  log() { echo "[vast-gpu-runner $(date -u +%H:%M:%S)] $*"; }
  # CONTAINER_API_KEY is Vast's per-instance key; it can only act on this instance.
  self_destroy() {
    log "destroying instance $VGR_ID ($1)"
    curl -sS -m 30 -X DELETE -H "Authorization: Bearer $VGR_KEY" \
      "https://console.vast.ai/api/v0/instances/$VGR_ID/" || true
  }
  [ -z "$VGR_KEY" ] && log "WARNING: no CONTAINER_API_KEY, the box cannot destroy itself"

  (sleep __MAX_SECS__; self_destroy "max runtime __MAX_SECS__s reached") &

  mkdir -p /opt/actions-runner && cd /opt/actions-runner || { self_destroy "no runner dir"; exit 1; }
  log "downloading runner"
  for i in 1 2 3; do
    curl -fsSL --retry 3 --speed-limit 100000 --speed-time 60 "__RUNNER_URL__" | tar xz && break
    log "download failed, try $i"; sleep 5
  done
  [ -x ./run.sh ] || { self_destroy "runner download failed"; exit 1; }

  # The runner's .NET needs ICU; slim images lack it, and invariant mode avoids an apt install.
  ldconfig -p 2>/dev/null | grep -q libicu || export DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1
  nvidia-smi -L || log "WARNING: nvidia-smi failed"

  log "starting runner"
  local jit="$VGR_JIT"
  RUNNER_ALLOW_RUNASROOT=1 env -u VGR_JIT -u VGR_KEY -u CONTAINER_API_KEY ./run.sh --jitconfig "$jit"
  log "runner exited with $?"
  self_destroy "runner finished"
}

vgr_main > >(tee -a /var/log/vast-gpu-runner.log) 2>&1 < /dev/null &
disown
