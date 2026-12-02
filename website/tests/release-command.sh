#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir "$tmp/bin" "$tmp/downloads"
export LC_ALL=C PATH="$tmp/bin:$PATH" INSTALLER="$tmp/fixture" RAN="$tmp/ran"
cat > "$tmp/bin/gh" <<'MOCK'
#!/usr/bin/env bash
set -eu
case "$1 $2" in
    'repo view') [[ $MODE != api-error ]]; printf '%s\n' "$TAG";;
    'release download') cp "$INSTALLER" install.sh; touch hdrop-deploy.sigstore.json;;
    'attestation verify')
        [[ $MODE != unverified && $* == *"--repo ZitaneLabs/hdrop"* &&
           $* == *"--bundle hdrop-deploy.sigstore.json"* && $* == *"--source-ref refs/tags/$TAG"* &&
           $* == *"--signer-workflow ZitaneLabs/hdrop/.github/workflows/release.yml"* &&
           $* == *"--deny-self-hosted-runners"* ]];;
    *) exit 2;;
esac
MOCK
cat > "$tmp/bin/curl" <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ $1 == -fsSLo && $3 == "https://github.com/ZitaneLabs/hdrop/releases/download/$TAG/install.sh" ]]
cp "$INSTALLER" "$2"
[[ $MODE != download-error ]]
MOCK
chmod +x "$tmp/bin/"*
echo 'printf "%s\n" "$0" "$1" > "$RAN"' > "$INSTALLER"

page=$tmp/index.html
cp website/index.html "$page"
render=(python3 website/release-command.py "$page")
export TAG='' MODE=ok
"${render[@]}"
cmp website/index.html "$page"
grep -Fq 'value="source" checked' "$page"
grep -Fq 'value="verified" disabled' "$page"
grep -Fq 'value="quick" disabled' "$page"

export TAG=v1.2.3
if MODE=api-error "${render[@]}" 2>/dev/null; then exit 1; fi
if MODE=unverified "${render[@]}" 2>/dev/null; then exit 1; fi
if TAG=v1.2.3-rc.1 "${render[@]}" 2>/dev/null; then exit 1; fi
cmp website/index.html "$page"
for legacy in v0.1.0 v1.2.3; do
    TAG=$legacy "${render[@]}"
    grep -Fq 'value="quick" disabled' "$page"
    grep -Fq 'value="verified" checked' "$page"
    grep -Fq "releases/download/$legacy/install.sh" "$page"
    cp website/index.html "$page"
done
grep -Fx '# hdrop: supports-piped-install' scripts/install-release.sh >> "$INSTALLER"
"${render[@]}"
grep -Fq 'value="quick" checked' "$page"
if grep -Eq 'value="(source|verified)" (checked|disabled)' "$page"; then exit 1; fi
command=$(python3 - "$page" <<'PY'
import html
from pathlib import Path
import re
import sys

page = Path(sys.argv[1]).read_text()

def command(method):
    match = re.search(rf'<code id="{method}-command"[^>]*>(.*?)</code>', page, re.S)
    return html.unescape(match.group(1).replace('<wbr>', ''))

assert command("quick") == "curl -fsSL https://github.com/ZitaneLabs/hdrop/releases/latest/download/install.sh | bash"
assert command("source") == "git clone https://github.com/ZitaneLabs/hdrop.git && ./hdrop/scripts/vps-install.sh --start"
print(command("verified"))
PY
)
[[ $command == '( installer=$(mktemp) &&'* && $command == *'bash "$installer" '"$TAG )" ]]
[[ $command != *trap* && $command != *'rm '* && $command != *--status* ]]
export TMPDIR="$tmp/downloads"
if MODE=download-error bash -c "$command" > "$tmp/log" 2>&1; then exit 1; fi
[[ ! -e $RAN ]]
bash -c "$command" > "$tmp/log"
mapfile -t execution < "$RAN"
[[ ${execution[0]} == "$TMPDIR/"* && ${execution[1]} == "$TAG" ]]
grep -Fxq "${execution[0]}: OK" "$tmp/log"
cmp "$INSTALLER" "${execution[0]}"
rm "$RAN"
echo '# altered after publication' >> "$INSTALLER"
if bash -c "$command" > "$tmp/log" 2>&1; then exit 1; fi
grep -Fq ': FAILED' "$tmp/log"
[[ ! -e $RAN ]]
if [[ ${1:-} == --browser ]]; then
    cp -r website/{site.css,site.js,assets} "$tmp/"
    node frontend/scripts/test-website-install.mjs "$page"
fi
echo 'Release command checks passed.'
