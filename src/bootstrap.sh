#!/bin/bash
# vast-gpu-runner bootstrap. Runs once as the instance's onstart script.
# src/modes.mjs fills the double-underscore placeholders before upload.
[ -z "${CONTAINER_API_KEY:-}" ] && [ -f /etc/environment ] && set -a && . /etc/environment && set +a
export VGR_KEY="${CONTAINER_API_KEY:-}" VGR_ID="${CONTAINER_ID:-}" VGR_JIT="${GHA_JITCONFIG:-}"
unset GHA_JITCONFIG
# Only keeps the config out of shells that source /etc/environment. It does not hide it from a
# root job: see the README's Security section for where it can still be read.
[ -f /etc/environment ] && sed -i '/^GHA_JITCONFIG=/d' /etc/environment

vgr_main() {
  set -u
  log() { echo "[vast-gpu-runner $(date -u +%H:%M:%S)] $*"; }
  # CONTAINER_API_KEY is Vast's per-instance key; it can only act on this instance.
  self_destroy() {
    log "destroying instance $VGR_ID ($1)"
    for _ in 1 2 3 4 5 6; do
      curl -fsS -m 30 -X DELETE -H "Authorization: Bearer $VGR_KEY" \
        "https://console.vast.ai/api/v0/instances/$VGR_ID/" && return
      sleep 10
    done
  }
  [ -z "$VGR_KEY" ] && log "WARNING: no CONTAINER_API_KEY, the box cannot destroy itself"

  (sleep __MAX_SECS__; self_destroy "max runtime __MAX_SECS__s reached") &

  # Seen on a Vast host: for the first seconds after onstart, every TLS connect failed (curl 35).
  for i in $(seq 1 36); do
    curl -fsS -m 10 -o /dev/null https://api.github.com/zen && break
    [ "$i" = 36 ] && { self_destroy "no route to GitHub after 3 min"; exit 1; }
    sleep 5
  done
  log "network up"

  mkdir -p /opt/actions-runner && cd /opt/actions-runner || { self_destroy "no runner dir"; exit 1; }
  # One stream from GitHub's release CDN ran at 1 to 3 MB/s on a 1 Gbps host, so fetch 8 ranges at once.
  fetch_parallel() {
    local n=8 size=__RUNNER_SIZE__ part i s e pids=()
    part=$(( (size + n - 1) / n ))
    for i in $(seq 0 $((n - 1))); do
      s=$((i * part)); e=$((s + part - 1)); [ $e -ge $size ] && e=$((size - 1))
      curl -fsSL -S --retry 5 --speed-limit 50000 --speed-time 60 -r $s-$e -o /tmp/vgr.part.$i "__RUNNER_URL__" &
      pids+=($!)
    done
    for i in "${pids[@]}"; do wait "$i" || { log "range fetch exited $?"; return 1; }; done
    local got; got=$(cat /tmp/vgr.part.* | wc -c)
    [ "$got" -eq "$size" ] || { log "got $got bytes, want $size"; return 1; }
    for i in $(seq 0 $((n - 1))); do cat /tmp/vgr.part.$i; done | tar xz
  }
  log "downloading runner"
  local ok=1
  if ! fetch_parallel; then
    log "parallel download failed, using one stream"
    rm -rf /opt/actions-runner/*
    curl -fsSL --retry 5 --speed-limit 50000 --speed-time 60 "__RUNNER_URL__" | tar xz || ok=0
  fi
  rm -f /tmp/vgr.part.*
  [ "$ok" = 1 ] && [ -x ./run.sh ] || { self_destroy "runner download failed"; exit 1; }
  log "runner unpacked"

  # The runner's .NET needs ICU; slim images lack it, and invariant mode avoids an apt install.
  ldconfig -p 2>/dev/null | grep -q libicu || export DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1
  nvidia-smi -L || log "WARNING: nvidia-smi failed"

  log "starting runner"
  # Through ACTIONS_RUNNER_INPUT_JITCONFIG, not --jitconfig, so it is not in ps output. It is still
  # in /proc/<pid>/environ of run.sh, and the runner writes it decoded to .runner, .credentials
  # and .credentials_rsaparams in this directory, all readable by a root job.
  ACTIONS_RUNNER_INPUT_JITCONFIG="$VGR_JIT" RUNNER_ALLOW_RUNASROOT=1 \
    env -u VGR_JIT -u VGR_KEY -u CONTAINER_API_KEY ./run.sh
  log "runner exited with $?"
  self_destroy "runner finished"
}

vgr_main > >(tee -a /var/log/vast-gpu-runner.log) 2>&1 < /dev/null &
disown
