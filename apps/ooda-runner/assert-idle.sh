# Sent to the runner's host by deploy-release.sh, just before it restarts the runner.
# assert_idle prints why a Bob session could still be using the runner, and fails.
# T3's own threads are not a reason: T3 is another service, and a restart leaves it alone (BOB-259).

# Sessions that the running service started or adopted and has not finished. This covers
# one that is only preparing its worktree. An end it does not recognise keeps it open.
open_sessions() {
  local since
  since="$(systemctl show -p ActiveEnterTimestamp --value ooda-runner.service)"
  [ -n "$since" ] || { echo "unknown: ooda-runner has no start time"; return; }
  sudo -n journalctl -u ooda-runner.service --since "$since" --no-pager -o cat | awk '
    function id(line) { return match(line, /[0-9a-f]+-[0-9a-f]+-[0-9a-f]+-[0-9a-f]+-[0-9a-f]+/) ? substr(line, RSTART, RLENGTH) : "" }
    /^\[bob-gw\] (Claiming session|Adopted live run) / || /^\[runner\] executing session / { open[id($0)] = 1 }
    /^\[bob-gw\] Session [^ ]+ (completed|failed|interrupted)/ || /^\[runner\] session [^ ]+ (completed|failed)/ { delete open[id($0)] }
    END { for (session in open) print "session " session }'
}

busy() {
  local pid unit
  # Every T3 run of Bob has a bridge, and every other one a supervisor, whichever service its agent belongs to.
  for pid in $(pgrep -u bob -f 't3-bridge\.ts|supervisor-wrapper'); do echo "Bob run, process $pid"; done
  for pid in $(ps -u bob -o pid=,args= | awk '/(^|[ \/])(claude|codex|grok)( |$)/ && !/--version( |$)/ { print $1 }'); do
    unit="$(sed -n 's#.*/\([^/]*\.service\).*#\1#p' "${PROC_ROOT:-/proc}/$pid/cgroup" 2>/dev/null | head -1)"
    [ -d "${PROC_ROOT:-/proc}/$pid" ] || continue # it ended meanwhile
    [ "$unit" = t3code-bob.service ] || echo "agent process $pid in ${unit:-an unknown service}"
  done
  sudo -n find "${RUNS_DIR:-/home/bob/.bob-runner/runs}" -mindepth 1 -maxdepth 1 -printf 'unfinished run %f\n' 2>/dev/null
  open_sessions
}

assert_idle() {
  local reasons
  # The release's own tests start bridges, and a session may be about to finish.
  for _ in $(seq 1 "${IDLE_TRIES:-30}"); do
    reasons="$(busy)" || { echo "Refusing: could not check for running sessions" >&2; return 1; }
    [ -z "$reasons" ] && return 0
    sleep "${IDLE_WAIT:-2}"
  done
  printf 'Refusing: the runner is in use. Retry when it is idle.\n%s\n' "$reasons" >&2
  return 1
}
