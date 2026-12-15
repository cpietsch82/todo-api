#!/bin/sh
# Checks that a deploy or restart causes no gap: sends requests in a loop while it runs and counts the answers.
#
# Usage:   scripts/deploy-check.sh [base-url] [duration-seconds]
#   base-url          entry point of the stack (the gateway), default http://localhost:8090
#   duration-seconds  stop after this long; without it the script runs until Ctrl-C
# Settings (environment): INTERVAL  pause between two rounds of requests in seconds, default 0.5
#
# Start it, then deploy or restart a service (admin api, or docker compose by hand), then stop it. Two requests per
# round, each in its own loop so a slow one does not hide a gap of the other:
#   GET  /api/health  expected 200, goes through the gateway to the api
#   POST /api/todos   expected 401: no token, an empty body, so nothing is created (safe to repeat, and no login
#                     attempts are counted like for /api/auth/login)
# Not covered: a long-lived request (the event stream of the comments needs a login, the script has no credentials).
#
# The summary lists how many answers each request got per status code. The exit code is 1 when any request failed:
# a status 5xx (e.g. 502 from the gateway) or no answer at all (connection error or timeout, shown as 000), else 0.
# A 429 is counted but is no failure: it comes from the rate limit of the api (RATE_LIMIT_PER_IP, 1000 requests per
# 15 minutes and IP by default; 4 requests per second use it up in about 4 minutes, so keep INTERVAL at 0.5 or more
# or raise the limit for the test). Needs curl.

BASE_URL=${1:-http://localhost:8090}
DURATION=${2:-}
INTERVAL=${INTERVAL:-0.5}
BASE_URL=${BASE_URL%/}

if ! command -v curl >/dev/null 2>&1; then
  echo "curl is required" >&2
  exit 2
fi
case $DURATION in
  '' | *[!0-9]*) [ -n "$DURATION" ] && { echo "duration has to be a number of seconds" >&2; exit 2; } ;;
esac

WORKDIR=$(mktemp -d "${TMPDIR:-/tmp}/deploy-check.XXXXXX") || exit 2
PIDS=""

summary() {
  trap '' INT TERM
  for pid in $PIDS; do kill "$pid" 2>/dev/null; done
  wait 2>/dev/null

  failed=0
  echo
  echo "Answers per request and status code:"
  for name in health post; do
    if [ -s "$WORKDIR/$name.codes" ]; then
      sort "$WORKDIR/$name.codes" | uniq -c | while read -r count code; do
        printf '  %-6s %s x %s\n' "$name" "$count" "$code"
      done
    else
      printf '  %-6s no request was sent\n' "$name"
    fi
    # 000 = no answer (connection refused or reset, timeout); 5xx = the gateway or the api failed
    bad=$(grep -c -E '^(000|5[0-9][0-9])$' "$WORKDIR/$name.codes" 2>/dev/null)
    failed=$((failed + ${bad:-0}))
  done

  if [ "$failed" -gt 0 ]; then
    echo
    echo "Failed requests (time, request, status):"
    sort "$WORKDIR/failures" | sed 's/^/  /'
    echo
    echo "FAILED: $failed request(s) got a 5xx status or no answer"
  else
    echo
    echo "OK: no request failed"
  fi
  rm -rf "$WORKDIR"
  [ "$failed" -eq 0 ]
}

# one loop: sends the request again and again, writes the status code of each answer to a file
loop() {
  name=$1
  expected=$2
  shift 2
  while :; do
    code=$(curl -s -o /dev/null --max-time 10 -w '%{http_code}' "$@") || true
    code=${code:-000}
    echo "$code" >>"$WORKDIR/$name.codes"
    case $code in
      000 | 5??) echo "$(date +%H:%M:%S) $name $code (expected $expected)" >>"$WORKDIR/failures" ;;
    esac
    sleep "$INTERVAL"
  done
}

: >"$WORKDIR/failures"
echo "Checking $BASE_URL every ${INTERVAL}s, stop with Ctrl-C${DURATION:+ or after ${DURATION}s}"

trap 'summary; exit $?' INT TERM

loop health 200 "$BASE_URL/api/health" &
PIDS="$!"
loop post 401 -X POST -H 'Content-Type: application/json' -d '{}' "$BASE_URL/api/todos" &
PIDS="$PIDS $!"

if [ -n "$DURATION" ]; then
  sleep "$DURATION"
else
  # sleeps in the foreground in small steps, so the trap runs at once on Ctrl-C
  while :; do sleep 1; done
fi

summary
