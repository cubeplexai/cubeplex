#!/bin/sh
# Start the Neko browser stack on demand (idempotent).
#
# opensandbox owns the container's main process (bootstrap.sh -> tail -f
# /dev/null) and runs agent commands through execd, so Neko cannot be the
# container CMD. The backend invokes this script via sandbox.execute the first
# time a live view is requested; the browser skill also calls it before
# agent-browser connect. Repeat calls must leave Chromium reachable on CDP
# 9222 — not just supervisord alive (closing the last tab can kill Chromium
# while Neko/Xorg keep running, leaving an empty desktop + connection refused).
set -eu

# Everything below needs root: the lock and pidfile live in /var/run, the
# runtime dirs get chowned, and supervisord drops privileges itself. The
# backend calls this with as_root=True, but agent commands run as
# sandbox.run_uid (1000) — so re-exec through sudo instead of dying on the
# first write, which also broke the "already running" fast path below.
#
# /etc/sudoers sets `Defaults env_reset` and does not include NEKO_* in
# env_keep, so a plain sudo would strip runtime-injected TURN/STUN ICE config.
# Without it, Neko falls back to Google STUN only, the WebRTC media path has no
# relay, and the live view white-screens. Preserve the vars across the re-exec
# via a temp file the root branch reads as data, not shell source: the JSON in
# NEKO_WEBRTC_ICESERVERS_* contains quotes that source strips.
if [ "$(id -u)" -ne 0 ]; then
    _neko_env=$(mktemp /tmp/.neko-env.XXXXXX)
    # shellcheck disable=SC2086
    env | grep '^NEKO_' > "$_neko_env" || true
    chmod 644 "$_neko_env"
    # NEKO_ENV_FILE is set on the sudo command line, not the inherited env,
    # so it survives env_reset and tells the root branch where to reload.
    exec sudo NEKO_ENV_FILE="$_neko_env" "$0" "$@"
fi
if [ -n "${NEKO_ENV_FILE:-}" ] && [ -f "$NEKO_ENV_FILE" ]; then
    while IFS= read -r _neko_entry; do
        _neko_name=${_neko_entry%%=*}
        _neko_value=${_neko_entry#*=}
        export "$_neko_name=$_neko_value"
    done < "$NEKO_ENV_FILE"
    rm -f "$NEKO_ENV_FILE"
fi

# sudo resets USER to root, but neko/chromium.conf expands %(ENV_USER)s into its
# `user=` and HOME directives — losing it runs Chromium and openbox as root and
# leaves a root-owned profile on the PVC that CubePlex can never write again.
export USER="${SUDO_USER:-${USER:-cubeplex}}"

PIDFILE="${PIDFILE:-/var/run/neko-supervisord.pid}"
SUPERVISORD_BIN="${SUPERVISORD_BIN:-/usr/bin/supervisord}"
SUPERVISORD_CONF="${SUPERVISORD_CONF:-/etc/neko/supervisord.conf}"
SUPERVISOR_SOCK="${SUPERVISOR_SOCK:-/var/run/supervisor.sock}"
NEKO_LOCK_FILE="${NEKO_LOCK_FILE:-/var/run/neko-start.lock}"
NEKO_LOG_DIR="${NEKO_LOG_DIR:-/var/log/neko}"
NEKO_RUNTIME_DIR="${NEKO_RUNTIME_DIR:-/tmp/runtime-neko}"
BROWSER_PROFILE_DIR="${BROWSER_PROFILE_DIR:-/workspace/.cubeplex-browser-profile}"
CDP_URL="${CDP_URL:-http://127.0.0.1:9222/json/version}"
NEKO_URL="${NEKO_URL:-http://127.0.0.1:8080/}"

DISPLAY_SPEC="${DISPLAY:-:99.0}"
DISPLAY_NUM="${DISPLAY_SPEC#:}"
DISPLAY_NUM="${DISPLAY_NUM%%.*}"
DISPLAY_NUM="${DISPLAY_NUM:-99}"
X_TMP_DIR="${X_TMP_DIR:-/tmp}"
X_LOCK="${X_TMP_DIR}/.X${DISPLAY_NUM}-lock"
X_SOCK="${X_TMP_DIR}/.X11-unix/X${DISPLAY_NUM}"
NEKO_INPUT_SOCK="${X_TMP_DIR}/xf86-input-neko.sock"

# Serialize concurrent invocations: without a lock, two pings can both pass the
# pre-check before the supervisor socket exists and both launch supervisord,
# racing on the socket/ports. flock makes check+start atomic; the lock releases
# when the script (fd 9) exits.
exec 9>"$NEKO_LOCK_FILE"
flock 9

cdp_ready() {
    curl -fsS -o /dev/null --max-time 2 "$CDP_URL" 2>/dev/null
}

neko_ready() {
    curl -fsS -o /dev/null --max-time 2 "$NEKO_URL" 2>/dev/null
}

# Profile must exist and be owned by the sandbox user before every Chromium
# (re)start — same reason as cold boot.
ensure_profile() {
    mkdir -p "$BROWSER_PROFILE_DIR"
    chown -R cubeplex:cubeplex "$BROWSER_PROFILE_DIR" 2>/dev/null || true
}

# Check whether the PID recorded in Xorg's lock file is still a live X server.
# Snapshot/resume or an unclean stop can leave /tmp/.X99-lock behind; Xorg then
# refuses to start as cubeplex ("Could not create server lock file").
x_lock_alive() {
    [ -f "$X_LOCK" ] || return 1
    _xpid=$(tr -dc '0-9' < "$X_LOCK" 2>/dev/null || true)
    [ -n "$_xpid" ] || return 1
    kill -0 "$_xpid" 2>/dev/null || return 1
    if [ -r "/proc/$_xpid/cmdline" ]; then
        tr '\0' ' ' < "/proc/$_xpid/cmdline" 2>/dev/null | grep -qiE '(^|/)X(org)?([[:space:]]|$)'
        return $?
    fi
    return 0
}

NEKO_HOME_DIR="${NEKO_HOME_DIR:-/workspace}"
mkdir_x11_ok() {
    mkdir -p "${X_TMP_DIR}/.X11-unix"
    chmod 1777 "${X_TMP_DIR}/.X11-unix" 2>/dev/null || true
    mkdir -p "${NEKO_HOME_DIR}/.config" "${NEKO_HOME_DIR}/.local/share/xorg" 2>/dev/null || true
    chown cubeplex:cubeplex \
        "${NEKO_HOME_DIR}/.config" \
        "${NEKO_HOME_DIR}/.local" \
        "${NEKO_HOME_DIR}/.local/share" \
        "${NEKO_HOME_DIR}/.local/share/xorg" 2>/dev/null || true
}

# Clear stale X11 lock/sockets before starting Xorg, or fix input-socket
# ownership if Xorg is already running under root so neko (cubeplex) can dial it.
prepare_x11() {
    mkdir_x11_ok
    if ! x_lock_alive; then
        rm -f "$X_LOCK" "$X_SOCK" "$NEKO_INPUT_SOCK"
    elif [ -S "$NEKO_INPUT_SOCK" ]; then
        chown cubeplex:cubeplex "$NEKO_INPUT_SOCK" 2>/dev/null || true
        chmod 666 "$NEKO_INPUT_SOCK" 2>/dev/null || true
    fi
}

prog_running() {
    supervisorctl -c "$SUPERVISORD_CONF" status "$1" 2>/dev/null | grep -q RUNNING
}

start_or_restart() {
    _prog="$1"
    if ! supervisorctl -c "$SUPERVISORD_CONF" start "$_prog" >/dev/null 2>&1; then
        supervisorctl -c "$SUPERVISORD_CONF" restart "$_prog" >/dev/null
    fi
}

# Chromium status line is e.g. "chromium   RUNNING   pid 123, uptime ..."
chromium_running() {
    prog_running chromium
}

# Wait until CDP answers (agent-browser connect) and optionally Neko (live view).
wait_for_ready() {
    need_neko="${1:-0}"
    i=0
    while [ "$i" -lt 30 ]; do
        if cdp_ready; then
            if [ "$need_neko" -eq 0 ] || neko_ready; then
                return 0
            fi
        fi
        i=$((i + 1))
        sleep 1
    done
    return 1
}

wait_for_neko() {
    i=0
    while [ "$i" -lt 30 ]; do
        if neko_ready; then
            return 0
        fi
        i=$((i + 1))
        sleep 1
    done
    return 1
}

# Supervisord is up, but x-server/openbox/neko may be FATAL or crash-looping
# (e.g. stale /tmp/.X99-lock after resume or root-owned xf86-input-neko.sock).
ensure_neko() {
    if neko_ready; then
        echo "neko already ready (port 8080)"
        return 0
    fi

    prepare_x11

    if ! x_lock_alive && ! prog_running x-server; then
        echo "x-server not running; starting"
        start_or_restart x-server
        _xi=0
        while [ "$_xi" -lt 5 ]; do
            [ -S "$NEKO_INPUT_SOCK" ] && break
            _xi=$((_xi + 1))
            sleep 1
        done
    fi

    if [ -S "$NEKO_INPUT_SOCK" ]; then
        chown cubeplex:cubeplex "$NEKO_INPUT_SOCK" 2>/dev/null || true
        chmod 666 "$NEKO_INPUT_SOCK" 2>/dev/null || true
    fi

    if ! prog_running openbox; then
        start_or_restart openbox
    fi

    echo "neko not ready (port 8080); restarting"
    supervisorctl -c "$SUPERVISORD_CONF" restart neko >/dev/null

    if wait_for_neko; then
        echo "neko ready (port 8080)"
        return 0
    fi

    echo "neko failed to become ready on port 8080; see /var/log/neko/neko.log" >&2
    supervisorctl -c "$SUPERVISORD_CONF" status >&2 || true
    return 1
}

# Supervisord is up, but Chromium may be STOPPED/FATAL/EXITED (user closed the
# last tab/window) or RUNNING with a dead CDP port (stuck process). Heal it.
ensure_chromium() {
    ensure_profile

    if chromium_running && cdp_ready; then
        echo "chromium already ready (CDP 9222)"
        return 0
    fi

    if chromium_running; then
        echo "chromium RUNNING but CDP down; restarting"
        supervisorctl -c "$SUPERVISORD_CONF" restart chromium >/dev/null
    else
        # FATAL/STOPPED/EXITED/BACKOFF — start clears FATAL; restart is a
        # fallback if the process is in a weird transitional state.
        echo "chromium not running; starting"
        start_or_restart chromium
    fi

    if wait_for_ready 0; then
        echo "chromium ready (CDP 9222)"
        return 0
    fi

    echo "chromium failed to become ready on CDP 9222; see /var/log/neko/chromium.log" >&2
    supervisorctl -c "$SUPERVISORD_CONF" status chromium >&2 || true
    return 1
}

# Check whether the running supervisord already has the requested ICE server
# config. If the agent booted start-browser.sh without TURN (or TURN config
# changed), restart supervisord so neko picks up the new NEKO_WEBRTC_ICESERVERS_*.
supervisord_ice_matches() {
    [ -n "${NEKO_WEBRTC_ICESERVERS_BACKEND:-}${NEKO_WEBRTC_ICESERVERS_FRONTEND:-}" ] || return 0
    _spid=$(supervisorctl -c "$SUPERVISORD_CONF" pid 2>/dev/null || true)
    [ -n "$_spid" ] && [ -r "/proc/$_spid/environ" ] || return 0
    if [ -n "${NEKO_WEBRTC_ICESERVERS_BACKEND:-}" ]; then
        _cur_be=$(tr '\0' '\n' < "/proc/$_spid/environ" 2>/dev/null \
            | sed -n 's/^NEKO_WEBRTC_ICESERVERS_BACKEND=//p' | head -n 1)
        [ "$_cur_be" = "$NEKO_WEBRTC_ICESERVERS_BACKEND" ] || return 1
    fi
    if [ -n "${NEKO_WEBRTC_ICESERVERS_FRONTEND:-}" ]; then
        _cur_fe=$(tr '\0' '\n' < "/proc/$_spid/environ" 2>/dev/null \
            | sed -n 's/^NEKO_WEBRTC_ICESERVERS_FRONTEND=//p' | head -n 1)
        [ "$_cur_fe" = "$NEKO_WEBRTC_ICESERVERS_FRONTEND" ] || return 1
    fi
    return 0
}

pid_alive() {
    kill -0 "$1" 2>/dev/null || return 1
    if [ -r "/proc/$1/stat" ]; then
        case "$(sed -n 's/.*) \([A-Za-z]\).*/\1/p' "/proc/$1/stat" 2>/dev/null || true)" in
            Z) return 1 ;;
        esac
    fi
    return 0
}

# Idempotency check must target the same supervisord (config/socket) we start
# below. Use a daemon-level `pid` check, not bare `status`: `supervisorctl
# status` returns non-zero if any managed child is down, which would falsely
# fall through and launch a second supervisord against the running one.
if [ -S "$SUPERVISOR_SOCK" ] && _old_spid=$(supervisorctl -c "$SUPERVISORD_CONF" pid 2>/dev/null); then
    if supervisord_ice_matches; then
        echo "neko stack already running"
        ensure_neko && ensure_chromium
        exit $?
    fi
    echo "neko ICE server config changed; restarting supervisord"
    supervisorctl -c "$SUPERVISORD_CONF" shutdown >/dev/null 2>&1 || true
    # Wait for the supervisord process itself to exit (it reaps all managed
    # children before terminating); polling `supervisorctl pid` alone races
    # because the XML-RPC socket closes before children finish shutting down.
    _si=0
    while [ "$_si" -lt 15 ]; do
        pid_alive "$_old_spid" || break
        _si=$((_si + 1))
        sleep 1
    done
    if pid_alive "$_old_spid"; then
        kill "$_old_spid" 2>/dev/null || true
        _si=0
        while [ "$_si" -lt 5 ]; do
            pid_alive "$_old_spid" || break
            _si=$((_si + 1))
            sleep 1
        done
    fi
    if pid_alive "$_old_spid"; then
        echo "old supervisord (pid $_old_spid) failed to exit after shutdown" >&2
        exit 1
    fi
fi

mkdir -p "$NEKO_LOG_DIR" "$NEKO_RUNTIME_DIR"
chown cubeplex:cubeplex "$NEKO_LOG_DIR" "$NEKO_RUNTIME_DIR" 2>/dev/null || true
prepare_x11
ensure_profile

# Daemonize supervisord; it brings up Xorg, openbox, pulseaudio, neko, chromium.
# Close the lock fd (9) in the child: otherwise supervisord (and its children)
# inherit it and hold the flock for their whole lifetime, so every later
# start-browser.sh blocks forever on flock and the live-view request hangs (500).
nohup "$SUPERVISORD_BIN" -c "$SUPERVISORD_CONF" >"${NEKO_LOG_DIR}/supervisord.boot.log" 2>&1 9>&- &
echo $! > "$PIDFILE"

# Wait for Neko (live view) and Chromium CDP (agent-browser) together.
if wait_for_ready 1; then
    echo "neko stack up"
    exit 0
fi

echo "neko stack failed to come up; see /var/log/neko/*.log" >&2
supervisorctl -c "$SUPERVISORD_CONF" status >&2 || true
exit 1
