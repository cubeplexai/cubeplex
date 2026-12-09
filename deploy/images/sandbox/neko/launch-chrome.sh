#!/bin/sh
# Chromium launcher run by supervisord (the [program:chromium] command). Runs on
# every (re)start, so all the profile cleanup below must be idempotent.
set -u

PROFILE=/workspace/.cubeplex-browser-profile
PREFS="$PROFILE/Default/Preferences"

# The profile lives on the PVC and is reused across sandboxes for the same user.
# A previous instance killed non-gracefully (sandbox stop, OOM, SIGKILL) leaves:
#  - a stale SingletonLock → new Chromium refuses to start ("profile in use");
#  - "exit_type":"Crashed" in Preferences → Chromium shows a "Restore pages?"
#    bubble and a "Something went wrong opening your profile" dialog on start.
# Clear the lock and rewrite the last-exit state to clean so startup is silent.
rm -f "$PROFILE"/Singleton* 2>/dev/null || true
if [ -f "$PREFS" ]; then
    sed -i \
        's/"exit_type":"[^"]*"/"exit_type":"Normal"/;s/"exited_cleanly":false/"exited_cleanly":true/' \
        "$PREFS" 2>/dev/null || true
fi

# Install the egress MITM CA into Chromium's NSS store so HTTPS interception
# doesn't show "Not Secure".
#  - CubePod mounts the per-pod CA at /etc/cubepod/ca/mitm-ca.crt and sets
#    CUBEPOD_EXTRA_CA_CERT.
#  - OpenSandbox's egress-ca-trust init container drops a real file at
#    /etc/ssl/certs/cubeplex-egress-ca.pem (see the webhook's patch.py;
#    /etc/ssl/certs/cubeplex-egress.pem is a dangling symlink and must be ignored).
# Absent whenever egress interception is off, hence the -s guard.
#
# certutil -N on an *existing* NSS DB can spin forever (busy-wait on a lock /
# re-init path) and block this launcher so Chromium never starts — supervisord
# still shows chromium RUNNING (the shell is alive) but CDP :9222 is dead.
# Only create the DB when missing, skip re-import when the exact same cert is
# already present, and bound every certutil with timeout so a bad DB never
# wedges the browser stack.
MITM_CA=""
for candidate in \
    "${CUBEPOD_EXTRA_CA_CERT:-}" \
    /etc/cubepod/ca/mitm-ca.crt \
    /etc/ssl/certs/cubeplex-egress-ca.pem; do
    if [ -n "$candidate" ] && [ -s "$candidate" ]; then
        MITM_CA="$candidate"
        break
    fi
done

import_mitm_ca() {
    NSS_DB="$1"
    mkdir -p "$NSS_DB"
    if [ ! -f "$NSS_DB/cert9.db" ]; then
        timeout 5 certutil -N -d "sql:$NSS_DB" --empty-password 2>/dev/null || true
    fi
    # Already imported with the exact same cert → skip (certutil -A on a
    # duplicate can also hang/prompt). If a new pod with a different per-pod CA
    # reuses the same /workspace PVC, replace the stale cert first.
    if timeout 5 certutil -L -d "sql:$NSS_DB" 2>/dev/null | grep -q "cubeplex-egress-ca"; then
        EXISTING_PEM="$(timeout 5 certutil -L -d "sql:$NSS_DB" -n "cubeplex-egress-ca" -a 2>/dev/null | tr -d '\r\n \t' || true)"
        WANT_PEM="$(tr -d '\r\n \t' < "$MITM_CA" 2>/dev/null || true)"
        if [ -n "$EXISTING_PEM" ] && [ "$EXISTING_PEM" = "$WANT_PEM" ]; then
            return 0
        fi
        timeout 5 certutil -D -d "sql:$NSS_DB" -n "cubeplex-egress-ca" 2>/dev/null || true
    fi
    timeout 5 certutil -A -d "sql:$NSS_DB" -n "cubeplex-egress-ca" -t "CT,," -i "$MITM_CA" \
        2>/dev/null || true
}

if [ -n "$MITM_CA" ] && [ -s "$MITM_CA" ]; then
    # Chromium <91 read ~/.pki/nssdb; modern (XDG) Chromium reads
    # ~/.local/share/pki/nssdb. Import into both so a Chromium upgrade in
    # the image doesn't silently break trust on existing profiles.
    for NSS_DB in "${HOME:-/workspace}/.pki/nssdb" \
        "${HOME:-/workspace}/.local/share/pki/nssdb"; do
        import_mitm_ca "$NSS_DB"
    done
fi

exec /ms-playwright/chrome \
    --no-sandbox \
    --test-type \
    --window-position=0,0 \
    --display="${DISPLAY:-:99.0}" \
    --user-data-dir="$PROFILE" \
    --no-first-run \
    --no-default-browser-check \
    --disable-infobars \
    --disable-session-crashed-bubble \
    --hide-crash-restore-bubble \
    --start-maximized \
    --force-dark-mode \
    --disable-gpu \
    --disable-software-rasterizer \
    --disable-dev-shm-usage \
    --remote-debugging-port=9222 \
    --remote-debugging-address=127.0.0.1 \
    --remote-allow-origins=* \
    about:blank
