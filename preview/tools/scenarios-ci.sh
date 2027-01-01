#!/usr/bin/env bash
# CI: one part of the preview scenarios (desktop and phone) in this runner's browser, results as <out>/results.json and the job
# summary. Never fails by itself: windows-check.yml's verdict job judges Windows against Linux.
#   bash preview/tools/scenarios-ci.sh <out-dir> [2/5]
out=${1:?out dir}
mkdir -p "$out"
node preview/serve.mjs --port 1500 > "$out/serve.log" 2>&1 &
srv=$!
for _ in $(seq 1 120); do curl -sf http://127.0.0.1:1500/before/__preview/info > /dev/null && break; sleep 2; done
PREVIEW_STEPS_MS=45000 PREVIEW_BEFORE=http://127.0.0.1:1500/before node preview/test.mjs --side before --part "${2:-1/1}" --shots "$out" --json "$out/results.json" > "$out/result.txt" 2>&1
echo "preview/test.mjs exit $?" >> "$out/result.txt"
tail -n 3 "$out/result.txt"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  { echo "## Harness scenarios ($(uname -s), part ${2:-1/1})"; echo; echo '```'; grep -E '^(FAIL|ok)|passed$' "$out/result.txt"; echo '```'; } >> "$GITHUB_STEP_SUMMARY"
fi
kill "$srv" 2>/dev/null || true
exit 0
