#!/bin/sh
# The box's test browser: Chromium, for a check or a recording, that always ends with whoever started it. Everything
# that opens one goes through here: vault-chat's own (server/headless.ts, scripts/typing-bench.mjs,
# preview/tools/browser.mjs) and every agent's shell, where it is `chromium` on the PATH (server/testBrowsers.ts).
# It takes Chromium's own arguments, so Playwright, Puppeteer or a plain spawn use it as they use Chromium.
#
# (2026-12-22: scripts that were cut off left about 20 browsers open; swap filled and the box crawled for 40 minutes.)
#
#   - It ends with its parent, however that ends, SIGKILL too: the kernel's parent-death signal ends `unshare`, and with
#     it the browser's pid namespace, so every process of the browser.
#   - Its profile goes with it: `flock` waits for the lock the browser holds while it lives, then deletes the profile.
#     A --user-data-dir of the caller's goes too when it is under /tmp and was new or empty at the start.
#   - At most $VC_BROWSER_MAX (6) are open on the box at once: each holds one numbered lock. The next waits up to
#     $VC_BROWSER_WAIT seconds (20), then fails with 75 and says so.
#   - It cannot leave its chat's memory limit: without the session bus Chromium cannot move itself to a unit of its own.
if [ -z "${VC_TB_PARENT:-}" ] && command -v setpriv >/dev/null; then
  VC_TB_PARENT=$PPID exec setpriv --pdeathsig KILL /bin/sh "$0" "$@"
fi
# (The one that started it went before the line above took hold: nobody is there to use the browser.)
[ -z "${VC_TB_PARENT:-}" ] || [ "$VC_TB_PARENT" = "$PPID" ] || exit 1
unset VC_TB_PARENT
self=$(readlink -f "$0" 2>/dev/null)
real=${VC_CHROMIUM:-}
for p in /run/current-system/sw/bin/chromium /usr/bin/chromium /usr/bin/chromium-browser /usr/bin/google-chrome; do
  [ -n "$real" ] && break
  [ -x "$p" ] && [ "$(readlink -f "$p")" != "$self" ] && real=$p
done
[ -n "$real" ] || { echo "test-browser: no Chromium on this machine" >&2; exit 127; }

profile=
for a in "$@"; do
  case $a in
    --version | --product-version | --help) exec "$real" "$@" ;;
    --user-data-dir=*) profile=${a#*=} ;;
  esac
done
for t in flock unshare; do command -v $t >/dev/null || exec "$real" "$@"; done

dir=${VC_BROWSER_DIR:-/tmp/vc-test-browsers}
max=${VC_BROWSER_MAX:-6}
mkdir -p "$dir" || exit 1
# What a launcher left whose clean-up was killed with it.
find "$dir" -maxdepth 1 -name 'p.??????' -mmin +1 2>/dev/null | while read -r l; do
  flock -n "$l" sh -c 'd=$(cat "$1"); [ -n "$d" ] && rm -rf -- "$d"; rm -f -- "$1"' sh "$l"
done

# A place among the open ones (fd 9; the browser keeps it).
end=$(($(date +%s) + ${VC_BROWSER_WAIT:-20}))
while :; do
  i=1
  while [ "$i" -le "$max" ]; do
    exec 9>>"$dir/slot.$i"
    flock -n 9 && break 2
    i=$((i + 1))
  done
  [ "$(date +%s)" -ge "$end" ] && { echo "test-browser: $max test browsers are already open on this box (the most allowed at once); close one of yours, or try again" >&2; exit 75; }
  sleep 0.3
done

# Its profile, and the lock (fd 8, the browser keeps it) whose release deletes it.
lock=$(mktemp "$dir/p.XXXXXX") || exit 1
exec 8>>"$lock"
flock -n 8
if [ -z "$profile" ]; then
  profile=$lock.d
  mkdir -m 700 "$profile"
  set -- "--user-data-dir=$profile" "$@"
  echo "$profile" >"$lock"
else
  case $profile in
    *..*) ;;
    /tmp/?* | "${TMPDIR:-/tmp}"/?*) [ -z "$(ls -A "$profile" 2>/dev/null)" ] && echo "$profile" >"$lock" ;;
  esac
fi
setsid flock "$lock" sh -c 'd=$(cat "$1"); [ -n "$d" ] && rm -rf -- "$d"; rm -f -- "$1"' sh "$lock" </dev/null >/dev/null 2>&1 3>&- 4>&- 8>&- 9>&- &

export DBUS_SESSION_BUS_ADDRESS=disabled:
[ -n "${WAYLAND_DISPLAY:-}" ] || unset XDG_RUNTIME_DIR
# The namespace's first process is a shell that a SIGTERM ends, and everything in the namespace with it.
set -- sh -c 'trap "exit 143" TERM INT HUP; "$@" <&0 & wait $!' sh "$real" "$@"
unshare --map-current-user --pid --fork --mount-proc true 2>/dev/null || exec "$@"
exec unshare --map-current-user --pid --fork --kill-child --forward-signals --mount-proc "$@"
