#!/usr/bin/env bash
# CI only. The org bot token can't read Actions results or artifacts, so each job commits its result here:
# branch ci-results, folder <name>/ (status.txt + the given files). Read with: git fetch origin ci-results
# Usage: tools/ci_publish.sh <name> <job-status> [files or dirs...]
set -uo pipefail
name=$1; status=$2; shift 2
d="$RUNNER_TEMP/ci-results"
url="https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git"
git config --global user.name ci; git config --global user.email ci@users.noreply.github.com
for i in 1 2 3 4 5 6 7 8 9 10; do
  rm -rf "$d"
  if ! git clone -q --depth 1 -b ci-results "$url" "$d" 2>/dev/null; then
    git init -q "$d" && git -C "$d" checkout -q -b ci-results && git -C "$d" remote add origin "$url"
  fi
  rm -rf "$d/$name"; mkdir -p "$d/$name"
  { echo "job $status"; echo "commit $GITHUB_SHA run $GITHUB_RUN_ID attempt $GITHUB_RUN_ATTEMPT"
    echo "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"; } > "$d/$name/status.txt"
  for f in "$@"; do [ -e "$f" ] && cp -r "$f" "$d/$name/"; done
  git -C "$d" add -A && git -C "$d" commit -qm "CI $name run $GITHUB_RUN_ID: $status" || true
  git -C "$d" push -q origin ci-results && exit 0
  echo "push to ci-results refused (attempt $i), retrying"
  sleep $((i * 3 + RANDOM % 7))
done
echo "could not publish to ci-results"; exit 0
