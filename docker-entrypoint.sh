#!/bin/sh
set -e

# The only place FORCE_RESET is read: the reset has to finish before the
# server opens the database.
if [ "${FORCE_RESET}" = "true" ]; then
  node dist/worker/index.js --force-reset
fi

node dist/server/index.js &
SERVER_PID=$!

node dist/worker/index.js &
WORKER_PID=$!

# From here on exit codes are inspected explicitly.
set +e

# The worker exits 0 on its own when POLL_INTERVAL is unset (run-once mode),
# so a clean worker exit is not a failure; the server keeps running.
WORKER_RUNNING=1
SLEEP_PID=

log() {
  echo "[entrypoint] $*" >&2
}

# Send TERM to whichever children are still running and wait for them to
# finish their own shutdown handlers. Prints the first non-zero exit code.
stop_children() {
  if [ "$WORKER_RUNNING" = 1 ]; then
    kill -TERM "$WORKER_PID" 2>/dev/null
  fi
  kill -TERM "$SERVER_PID" 2>/dev/null
  [ -n "$SLEEP_PID" ] && kill "$SLEEP_PID" 2>/dev/null
  wait "$SERVER_PID"
  server_rc=$?
  worker_rc=0
  if [ "$WORKER_RUNNING" = 1 ]; then
    wait "$WORKER_PID"
    worker_rc=$?
  fi
  [ "$server_rc" -ne 0 ] && return "$server_rc"
  return "$worker_rc"
}

on_signal() {
  log "received $1, stopping server and worker"
  trap '' TERM INT
  stop_children
  exit $?
}

trap 'on_signal TERM' TERM
trap 'on_signal INT' INT

# busybox ash has no `wait -n`, so poll the children. Waiting on a background
# sleep keeps the shell responsive to TERM/INT (traps run as soon as `wait`
# is interrupted) and lets ash reap exited children so `kill -0` sees them.
while :; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    wait "$SERVER_PID"
    rc=$?
    log "server exited with code $rc, stopping worker"
    trap '' TERM INT
    stop_children
    [ "$rc" -eq 0 ] && rc=1
    exit "$rc"
  fi

  if [ "$WORKER_RUNNING" = 1 ] && ! kill -0 "$WORKER_PID" 2>/dev/null; then
    wait "$WORKER_PID"
    rc=$?
    WORKER_RUNNING=0
    if [ "$rc" -ne 0 ]; then
      log "worker exited with code $rc, stopping server"
      trap '' TERM INT
      stop_children
      exit "$rc"
    fi
    log "worker finished (run-once mode), server keeps running"
  fi

  sleep 1 &
  SLEEP_PID=$!
  wait "$SLEEP_PID"
  SLEEP_PID=
done
