#!/bin/bash
# Usage: tools/measure.sh <run_id> [owner/repo]
# Prints run timing (seconds from run creation) and the Vast cost the stop step logged.
set -euo pipefail
run=$1
repo=${2:-Teraflop-Inc/vast-gpu-runner}
gh api "repos/$repo/actions/runs/$run" --jq '"run \(.id) \(.conclusion) created \(.created_at) \(.html_url)"'
gh api "repos/$repo/actions/runs/$run/jobs" --jq '
  .jobs[] | [.name, .conclusion, .started_at, .completed_at] | @tsv' |
while IFS=$'\t' read -r name concl started done; do
  created=$(gh api "repos/$repo/actions/runs/$run" --jq .created_at)
  s=$(( $(date -j -u -f %Y-%m-%dT%H:%M:%SZ "$started" +%s) - $(date -j -u -f %Y-%m-%dT%H:%M:%SZ "$created" +%s) ))
  e=$(( $(date -j -u -f %Y-%m-%dT%H:%M:%SZ "$done" +%s) - $(date -j -u -f %Y-%m-%dT%H:%M:%SZ "$created" +%s) ))
  printf '%-14s %-9s start +%4ss  end +%4ss\n' "$name" "$concl" "$s" "$e"
done
gh run view "$run" -R "$repo" --log 2>/dev/null | grep -E "Destroying instance|Verified:|Runner online after|Attempt [0-9]" | sed -E 's/^[^\t]*\t[^\t]*\t[^ ]+ //' || true
