#!/usr/bin/env bash
# The nightly numbers (Practice.md "Landing is inference"; report 35 gap 5: the scoreboard and the bench ran only by
# hand). Run by vc-numbers-nightly.timer (server/deploy), after the nightly ship run. On a quiet box (no chat turn for
# 10 minutes, at most 2 h of waiting; the ship lock held while the bench runs, so no ship runs beside it):
#   1. numbers.py over the last 7 days: how many landed ships it could tie to an ask, their blue share of ask -> landed
#      (and -> accepted) and where the time went, tokens per ask, limit hours, failed ships; a sample that did not
#      change since the last night says so;
#   2. the agent bench (bench.mjs, asks.mjs: ~26 asks against a safe copy of the box data, the box's running server
#      build) when the prompt or tool text changed on main since its last run, or its last run is 7 days old;
# and writes ~/agent-work/vault-chat/numbers/<date>.json, latest.json and <date>.result (one line). The agent reads
# them as box:perf state numbers.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=/home/carlwilsn/vc/projects/vault-chat
STATE=/home/carlwilsn/.local/state/vault-chat-server
OUT=/home/carlwilsn/agent-work/vault-chat/numbers
LOCK=/home/carlwilsn/.local/lib/vault-chat/simple-ship/ship.lock
NODE=$(readlink -f "$(command -v node)")
FLOCK=$(readlink -f "$(command -v flock)")
day=$(date +%F)
mkdir -p "$OUT/bench"
log="$OUT/$day.log"
exec >> "$log" 2>&1
echo "== $(date -Is) nightly numbers"

# Quiet: no chat turn written in the last 10 minutes.
for _ in $(seq 1 24); do
  age=$(( $(date +%s) - $(stat -c %Y "$STATE/logs/turns.jsonl" 2>/dev/null || echo 0) ))
  [ "$age" -ge 600 ] && break
  echo "busy (last turn ${age}s ago): waiting 5 min"
  sleep 300
done

python3 -I "$HERE/numbers.py" --json "$OUT/$day.json" --previous "$OUT/latest.json"
rc=$?

# The bench when what the agent is told changed (the prompt, the context, the tools' text) since its last run.
TEXT_PATHS=(server/engine/prompt.ts server/context server/mcp server/model server/boxOffers.ts server/pluginOffersTool.ts server/layoutTool.ts server/hostBuild.ts server/screenTool.ts src-tauri/defaults)
changed=$(git -C "$REPO" log -1 --format=%H refs/heads/main -- "${TEXT_PATHS[@]}")
last=$(ls -t "$OUT"/bench/*.json 2>/dev/null | head -1)
lastRev=$([ -n "$last" ] && python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["summary"].get("main",""))' "$last" 2>/dev/null)
lastAge=$([ -n "$last" ] && echo $(( ($(date +%s) - $(stat -c %Y "$last")) / 86400 )) || echo 999)
bench="skipped: no prompt or tool text change since the last bench ($(basename "${last:-none}"))"
if [ -z "$lastRev" ] || ! git -C "$REPO" merge-base --is-ancestor "$changed" "$lastRev" 2>/dev/null || [ "$lastAge" -ge 7 ]; then
  main=$(git -C "$REPO" rev-parse refs/heads/main)
  label="nightly-$day"
  "$FLOCK" "$LOCK" "$NODE" "$HERE/bench.mjs" --server "$STATE/current" --modules "$REPO/node_modules" --label "$label" --out "$OUT/bench" --port 18871
  if [ -f "$OUT/bench/$label.json" ]; then
    python3 - "$OUT/bench/$label.json" "$main" <<'EOF'
import json, shutil, sys
p, main = sys.argv[1], sys.argv[2]
d = json.load(open(p)); d["summary"]["main"] = main
json.dump(d, open(p, "w"), indent=1)
# The copy of the box data it ran on: gone once scored.
c = d["summary"].get("copy") or ""
if c.startswith("/tmp/vc-bench/"): shutil.rmtree(c, ignore_errors=True)
EOF
    bench=$(python3 - "$OUT/bench/$label.json" <<'EOF'
import json, sys
s = json.load(open(sys.argv[1]))["summary"]
slow = f", {s['slowAnswers']} slow answers (longest {round(s['slowestMs'] / 1000)} s)" if s.get("slowAnswers") else ""
print(f"{s['passed']}/{s['asks']} passed, {s['tokensSum']} tokens (median {s['tokensMedian']}) on main {s['main'][:8]}{slow}")
EOF
)
  else
    bench="FAILED: no results (see $log)"
  fi
fi

python3 - "$OUT" "$day" "$bench" <<'EOF'
import json, os, sys
out, day, bench = sys.argv[1:]
p = f"{out}/{day}.json"
d = json.load(open(p)) if os.path.exists(p) else {"line": "numbers.py failed (see the log)"}
d["bench"] = bench
json.dump(d, open(p, "w"), indent=1)
json.dump(d, open(f"{out}/latest.json", "w"), indent=1)
open(f"{out}/{day}.result", "w").write(f"{d['line']}\nbench: {bench}\n")
EOF
echo "== $(date -Is) done (numbers exit $rc)"
