#!/bin/bash
# End-to-end check against a real pi binary + a mock provider (no real API calls). Needs `pi` and node >= 22.19 on PATH.
# Usage: [MOCK_IMAGES=n] [PI_ARGS=@user.png] run.sh <scenario-name> <ENV=VAL ...>
# MOCK_IMAGES = how many read tool calls the mock asks for (default 5). PI_ARGS = extra pi args, e.g. "@user.png".
# INSTALL_SRC=<dir|source>: `pi install` it into the temp agent dir first and load it from settings instead of -e (tests the packaged form).
# Isolated: temp PI_CODING_AGENT_DIR, temp sessions, offline, mock provider; ~/.pi is not read or written.
set -u
# if you use an HTTP proxy, the mock (loopback) must bypass it
unset http_proxy https_proxy all_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY; export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost
HERE=$(cd "$(dirname "$0")" && pwd); EXT=${EXT_PATH:-$(cd "$HERE/../.." && pwd)/src/image-molt.ts}   # EXT_PATH: test another copy, e.g. an installed package
name=$1; shift
T=${TMPDIR:-/tmp}/pi-image-molt-$name; rm -rf "$T"; mkdir -p "$T/work" "$T/agent" "$T/sessions"
PORT=$((18700 + RANDOM % 200))
node "$HERE/make-pngs.mjs" "$T/work" 5
cp "$T/work/img5.png" "$T/work/user.png"   # a "user-attached" image (distinct file name)
MOCK_IMAGES=${MOCK_IMAGES:-5} node "$HERE/mock-server.mjs" $PORT "$T/req" > "$T/server.log" 2>&1 & SRV=$!
sleep 1
cd "$T/work"
if [ -n "${INSTALL_SRC:-}" ]; then
  PI_CODING_AGENT_DIR="$T/agent" PI_OFFLINE=1 pi install "$INSTALL_SRC" > "$T/install.out" 2>&1; echo "pi install exit=$?: $(head -c 300 "$T/install.out")"
  PI_CODING_AGENT_DIR="$T/agent" pi list 2>&1 | head -5
  EXTARGS=(-e "$HERE/mock-provider.ts")
else
  EXTARGS=(-ne -e "$HERE/mock-provider.ts" -e "$EXT")
fi
env "$@" MOCK_URL=http://127.0.0.1:$PORT/v1 PI_OFFLINE=1 PI_CODING_AGENT_DIR="$T/agent" PI_IMAGE_MOLT_LOG="$T/replaced.log" \
  pi "${EXTARGS[@]}" --model mock/mock-vision --session-dir "$T/sessions" --tools read \
  -p ${PI_ARGS:-} "Read img1.png to img5.png with the read tool, one per turn, then say done." < /dev/null > "$T/pi.out" 2>&1
echo "pi exit=$? out: $(head -c 300 "$T/pi.out")"
kill $SRV 2>/dev/null; wait $SRV 2>/dev/null
node "$HERE/analyze.mjs" "$T/req" "$T/sessions"
echo "image-molt ($T/agent/image-molt):"; ls -la "$T/agent/image-molt" 2>/dev/null | sed "s|$T|\$T|" || true
echo "molt-stats:"; node "$HERE/../../src/molt-stats.mjs" --log "$T/replaced.log" --session "$(find "$T/sessions" -name "*.jsonl" | head -1)" 2>&1 | head -${STATS_LINES:-14} || echo "(none)"
