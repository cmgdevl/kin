#!/usr/bin/env bash
# Real Base Sepolia run: deploy Kin (unless the recorded deployment is live and matches this code) -> Gate B (launch,
# rejected swap through Uniswap's PoolSwapTest, capped + vaulted KinRouter buy) -> one attack-sandbox run.
# Gate B's window opens after the hook's minimum review period (KIN_MIN_REVIEW_SECONDS, 1800 by default).
# The sandbox runs on its own deployment (deployments/84532-sandbox.json), whose hook has no review period,
# so its window can open within seconds.
#
# Settings come from the environment, then contracts/.env, then engine/.env (earlier wins; blank = unset):
#   BASE_SEPOLIA_RPC_URL (default: the public https://sepolia.base.org), DEPLOYER_PRIVATE_KEY (funded with Base Sepolia ETH),
#   SANDBOX_RELAYER_KEY (funded; defaults to the deployer key), optional SANDBOX_EXPLORER_URL.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
. "$ROOT/engine/scripts/run-env.sh"
load_env "$ROOT/contracts/.env" "$ROOT/engine/.env"
: "${BASE_SEPOLIA_RPC_URL:=https://sepolia.base.org}" "${DEPLOYER_PRIVATE_KEY:?set DEPLOYER_PRIVATE_KEY}"
RPC="$BASE_SEPOLIA_RPC_URL"
[ "$(cast chain-id --rpc-url "$RPC")" = "84532" ] || { echo "BASE_SEPOLIA_RPC_URL is not Base Sepolia"; exit 1; }
DEPLOYER=$(cast wallet address --private-key "$DEPLOYER_PRIVATE_KEY")
echo "== deployer $DEPLOYER: $(cast balance "$DEPLOYER" --rpc-url "$RPC" --ether) ETH on Base Sepolia"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p "$ROOT/reports"
cd "$ROOT/contracts"
DEP=deployments/84532.json

# A deployment file is trusted only if every recorded contract has code onchain. forge writes the file
# during simulation, so a failed broadcast can leave one behind that points at nothing. An RPC error while
# checking stops the run: it must never be mistaken for "has code", nor trigger a needless redeploy.
deployment_live() {
  local f=${1:-$DEP} k a code
  [ -f "$f" ] || return 1
  [ "$(jq -r .chainId "$f")" = "84532" ] || return 1
  for k in kinRouter kinHook kinVault factory plainFactory; do
    a=$(jq -r ".$k // empty" "$f")
    [ -n "$a" ] || return 1
    if ! code=$(cast code "$a" --rpc-url "$RPC"); then
      echo "RPC error while checking $k at $a; stopping" >&2
      exit 1
    fi
    if ! [[ "$code" =~ ^0x[0-9a-fA-F]*$ ]]; then
      echo "unexpected reply while checking $k at $a: '$code'; stopping" >&2
      exit 1
    fi
    [ "$code" != "0x" ] || return 1
  done
}
# The engine signs permits in the format this code's hook checks, so a live hook with another format is outdated.
PERMIT_TYPE=$(grep -oE 'KinPermit\([^)]*\)' src/KinHook.sol | grep 'bytes32 poolId' | head -1)
[ -n "$PERMIT_TYPE" ] || { echo "no KinPermit type found in src/KinHook.sol"; exit 1; }
PERMIT_HASH=$(cast keccak "$PERMIT_TYPE")
# As above, only a clear answer counts: a hook that reverts has no such function; any other error stops the run.
# (cast can print an error and still exit 0, so this reads the reply, not the exit code.)
deployment_current() {
  local hook out
  hook=$(jq -r .kinHook "$1")
  out=$(cast call "$hook" "PERMIT_TYPEHASH()(bytes32)" --rpc-url "$RPC" 2>&1) || true
  [[ "$out" == *"execution reverted"* ]] && return 1
  if ! [[ "$out" =~ ^0x[0-9a-fA-F]{64}$ ]]; then
    echo "could not read the permit format of $hook: $out; stopping" >&2
    exit 1
  fi
  [ "$out" = "$PERMIT_HASH" ]
}
# True if the recorded deployment can be used; otherwise moves its file aside (the old contracts stay onchain).
usable() {
  local f=$1 why=replaced
  [ -f "$f" ] || return 1
  if deployment_live "$f"; then
    deployment_current "$f" && return 0
    echo "== $f is live but uses an older permit format than this code: deploying new contracts"
  else
    why=stale
    echo "== $f has no code onchain"
  fi
  mv "$f" "${f%.json}.${why}-${STAMP}.json"
  echo "   kept as ${f%.json}.${why}-${STAMP}.json"
  return 1
}
if usable "$DEP"; then
  echo "== using the recorded deployment (live, current permit format)"
else
  echo "== deploy Kin to Base Sepolia"
  forge script script/DeployKin.s.sol --rpc-url "$RPC" --broadcast --slow
  deployment_live && deployment_current "$DEP" || { echo "deployment did not land onchain; see the forge output above"; exit 1; }
  NEW=1
fi
jq . "$DEP"

SBX=deployments/84532-sandbox.json
if usable "$SBX"; then
  echo "== using the recorded sandbox deployment (live, current permit format)"
else
  echo "== deploy the sandbox's own Kin contracts (no minimum review period)"
  KIN_DEPLOYMENT_NAME=sandbox KIN_MIN_REVIEW_SECONDS=0 KIN_MIN_WINDOW_SECONDS=60 \
    forge script script/DeployKin.s.sol --rpc-url "$RPC" --broadcast --slow
  deployment_live "$SBX" && deployment_current "$SBX" || { echo "sandbox deployment did not land onchain; see the forge output above"; exit 1; }
fi

# forge script can print "Error: script failed" and still exit 0, so every step below is checked onchain.
num() { awk '{print $1}'; } # strip cast's "[1e15]" annotations
FACTORY=$(jq -r .factory "$DEP"); HOOK=$(jq -r .kinHook "$DEP"); VAULT=$(jq -r .kinVault "$DEP")

# A Gate B launch from an interrupted run is reused while its window is still ahead or open (its window opens
# only after the hook's review period, so creating a new one means another ~30 min wait).
GB=deployments/84532-gateb.json
COUNT=$(cast call "$FACTORY" "launchCount()(uint256)" --rpc-url "$RPC" | num)
if [ -f "$GB" ] && [ "$COUNT" -gt 0 ] && [ "$(jq -r .launchIndex "$GB")" = "$((COUNT - 1))" ] \
  && [ "$(cast block latest -f timestamp --rpc-url "$RPC")" -lt "$(jq -r .windowEnd "$GB")" ]; then
  echo "== Gate B: reusing launch $((COUNT - 1)) (window opens at $(jq -r .windowStart "$GB"))"
  AFTER=$COUNT
else
  echo "== Gate B: create launch"
  BEFORE=$COUNT
  forge script script/GateB.s.sol:GateBCreateLaunch --rpc-url "$RPC" --broadcast --slow > "$ROOT/reports/gate-b-create-${STAMP}.log" 2>&1 || true
  AFTER=$(cast call "$FACTORY" "launchCount()(uint256)" --rpc-url "$RPC" | num)
  if [ "$AFTER" -le "$BEFORE" ] || [ "$(jq -r .launchIndex "$GB" 2>/dev/null)" != "$((AFTER - 1))" ]; then
    tail -20 "$ROOT/reports/gate-b-create-${STAMP}.log"; echo "GATE B: launch creation failed (factory launchCount $BEFORE -> $AFTER)"; exit 1
  fi
  grep -E "launch index|window opens" "$ROOT/reports/gate-b-create-${STAMP}.log" || true
fi
OPENS=$(jq -r .windowStart deployments/84532-gateb.json)
echo "== waiting for the window (opens at $OPENS)"
until [ "$(cast block latest -f timestamp --rpc-url "$RPC")" -ge "$OPENS" ]; do sleep 3; done
echo "== Gate B: other router must be rejected, KinRouter buy must land"
forge script script/GateB.s.sol:GateBSwap --rpc-url "$RPC" --broadcast --slow > "$ROOT/reports/gate-b-${STAMP}.log" 2>&1 || true
# The pool id is keccak256(abi.encode(PoolKey)) of the key the factory recorded (forge's simulated id can differ).
KEY=$(cast call "$FACTORY" "launchKey(uint256)((address,address,uint24,int24,address))" "$((AFTER - 1))" --rpc-url "$RPC" | sed -E 's/ ?\[[^]]*\]//g' | tr -d ' ')
POOL=$(cast keccak "$(cast abi-encode "f((address,address,uint24,int24,address))" "$KEY")")
ENTITY=$(jq -r .entityId deployments/84532-gateb.json); BUYER=$(jq -r .buyer deployments/84532-gateb.json)
SPENT=$(cast call "$HOOK" "entitySpent(bytes32,bytes32)(uint256)" "$POOL" "$ENTITY" --rpc-url "$RPC" | num)
OWED=$(cast call "$VAULT" "owed(bytes32,address)(uint256)" "$POOL" "$BUYER" --rpc-url "$RPC" | num)
if ! grep -q "UntrustedRouter: OK" "$ROOT/reports/gate-b-${STAMP}.log" || [ "$SPENT" = "0" ] || [ "$OWED" = "0" ]; then
  tail -20 "$ROOT/reports/gate-b-${STAMP}.log"
  echo "GATE B FAILED: other-router rejection logged: $(grep -c 'UntrustedRouter: OK' "$ROOT/reports/gate-b-${STAMP}.log"), onchain entity spend $SPENT, vaulted $OWED"
  exit 1
fi
echo "GATE B PASSED: other router rejected (UntrustedRouter); onchain entity spend $SPENT wei, $OWED tokens vaulted for $BUYER"

if [ -n "${NEW:-}" ]; then
  echo "== new contracts are live. Next:"
  echo "   1. commit contracts/deployments/84532*.json, then redeploy the engine (its image contains them)"
  echo "   2. set NEXT_PUBLIC_DEPLOYMENT_JSON on Vercel to this, then redeploy the site:"
  jq -c . "$ROOT/contracts/$DEP"
fi

echo "== attack sandbox: one run"
cd "$ROOT/engine"
SANDBOX_RPC_URL="${SANDBOX_RPC_URL:-$RPC}" SANDBOX_RELAYER_KEY="${SANDBOX_RELAYER_KEY:-$DEPLOYER_PRIVATE_KEY}" \
  SANDBOX_DEPLOYMENT="$ROOT/contracts/$SBX" \
  SANDBOX_PER_WALLET_ETH="${SANDBOX_PER_WALLET_ETH:-0.00002}" \
  bun run src/sandbox/cli.ts | tee "$ROOT/reports/sandbox-${STAMP}.log" | tail -1
echo "logs in reports/, stamp ${STAMP}"
