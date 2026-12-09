#!/usr/bin/env bash
# Start a local solana-test-validator for the e2e tests, preloaded with mainnet copies of the USDC mint and
# 3 Meteora DLMM SOL/USDC lbPair accounts (test/validator-accounts/*.json). Waits until it answers.
# Usage: scripts/test-validator.sh [ledger-dir]   (then: SOLANA_RPC_URL=http://127.0.0.1:8899 npm run test:e2e)
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
ledger="${1:-${TMPDIR:-/tmp}/codama-mcp-ledger}"
args=(--reset --quiet --ledger "$ledger" --rpc-port 8899 --limit-ledger-size 10000)
for f in "$here"/test/validator-accounts/*.json; do
  addr="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).pubkey)' "$f")"
  args+=(--account "$addr" "$f")
done
setsid nohup solana-test-validator "${args[@]}" > "$ledger.log" 2>&1 < /dev/null &
echo $! > "$ledger.pid"
for i in $(seq 1 60); do
  if curl -s -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' http://127.0.0.1:8899 | grep -q '"ok"'; then
    echo "solana-test-validator up (pid $(cat "$ledger.pid"))"; exit 0
  fi
  sleep 1
done
echo "validator did not start"; tail -50 "$ledger.log"; exit 1
