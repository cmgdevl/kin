#!/usr/bin/env bash
# Tries to get around the limit in every way we know, against the real contracts and engine on a local chain whose
# clock is moved forward by days (scripts/attacks-local.ts). Exits non-zero if any attack gets more than it should.
#   ./engine/scripts/attacks-local.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RPC="http://127.0.0.1:${ANVIL_PORT:-8551}"
export DATA_DIR=$(mktemp -d)
anvil --port "${ANVIL_PORT:-8551}" --silent &
ANVIL_PID=$!
trap 'kill $ANVIL_PID 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 0.2; done
WALLET=$(cast wallet new --json)
field() { echo "$WALLET" | jq -r "(if type==\"object\" and has(\"data\") then .data else . end | if type==\"array\" then .[0] else . end).$1"; }
export DEPLOYER_PRIVATE_KEY=$(field private_key)
cast rpc --rpc-url "$RPC" anvil_setBalance "$(field address)" 0x56BC75E2D63100000 >/dev/null
(cd "$ROOT/contracts" && forge script script/DeployKin.s.sol --rpc-url "$RPC" --broadcast >/dev/null)
cd "$ROOT/engine"
RPC_URL="$RPC" ADMIN_KEY="$DEPLOYER_PRIVATE_KEY" DEPLOYMENT="$ROOT/contracts/deployments/31337.json" bun run scripts/attacks-local.ts
