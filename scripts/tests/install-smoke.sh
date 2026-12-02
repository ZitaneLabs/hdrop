#!/usr/bin/env bash
# Only for disposable GitHub runners: binds ports 80/443 and adds a local hostname.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && -n ${RUNNER_TEMP:-} ]]
cd "$(mktemp -d "$RUNNER_TEMP/hdrop-smoke.XXXXXX")"
export COMPOSE_PROJECT_NAME=hdrop HDROP_TEST_URL=https://drop.home.arpa

# Compare Pages with the independently verified command before executing it.
command=$(python3 - "$1" "$RUNNER_TEMP" <<'PY'
import html
from pathlib import Path
import re
import sys

method, directory = sys.argv[1:]
def command(filename):
    page = (Path(directory) / filename).read_text()
    if 'value="quick" checked' not in page:
        sys.exit(f"{filename}: quick install is unavailable")
    match = re.search(rf'<code id="{method}-command">([^<]+)</code>', page)
    if not match:
        sys.exit(f"{filename}: missing {method} command")
    return html.unescape(match[1])

expected = command("expected.html")
if command("live.html") != expected:
    sys.exit("Published command differs from the verified release")
print(expected)
PY
)

# Bootstrap Caddy's private CA in the same data volume its real service will
# use. Only the test clients trust this CA; public DNS and ACME are unnecessary.
echo '127.0.0.1 drop.home.arpa' | sudo tee -a /etc/hosts >/dev/null
docker volume create --label com.docker.compose.project=hdrop --label com.docker.compose.volume=caddy_data hdrop_caddy_data
docker run -d --name smoke-ca --network none -v hdrop_caddy_data:/data caddy:2-alpine \
    caddy file-server --domain drop.home.arpa
for ((i = 0; i < 30; i++)); do
    if docker cp smoke-ca:/data/caddy/pki/authorities/local/root.crt root.crt 2>/dev/null; then break; fi
    sleep 1
done
docker rm -f smoke-ca
cat /etc/ssl/certs/ca-certificates.crt root.crt > ca-bundle.crt
export CURL_CA_BUNDLE="$PWD/ca-bundle.crt"
# Chromium picks the legacy database when it already exists.
nss="$HOME/.local/share/pki/nssdb"
if [[ -d $HOME/.pki/nssdb ]]; then nss="$HOME/.pki/nssdb"; fi
mkdir -p "$nss"
if [[ ! -f $nss/cert9.db ]]; then certutil -N --empty-password -d "sql:$nss"; fi
certutil -A -d "sql:$nss" -n hdrop-smoke -t 'C,,' -i root.crt

export command TERM=xterm
expect <<'TCL'
set timeout 1800
spawn bash -o pipefail -c $env(command)
expect_before timeout { exit 1 }
expect "Enable IPv6 VPS networking?"
send "n\r"
expect "Public hostname"
send "drop.home.arpa\r"
expect "Customize storage"
send "\r"
expect "hdrop is ready at https://drop.home.arpa"
expect eof
exit [lindex [wait] 3]
TCL

cd "$GITHUB_WORKSPACE/frontend"
npx playwright test e2e/vps.spec.ts
