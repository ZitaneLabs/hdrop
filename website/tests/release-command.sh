#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir "$tmp/bin" "$tmp/downloads"
export PATH="$tmp/bin:$PATH" INSTALLER="$tmp/fixture" RAN="$tmp/ran"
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
MOCK
chmod +x "$tmp/bin/"*
echo 'printf "%s" "$1" > "$RAN"' > "$INSTALLER"

page=$tmp/index.html
cp website/index.html "$page"
render=(python3 website/release-command.py "$page")
export TAG='' MODE=ok
"${render[@]}"
cmp website/index.html "$page"

export TAG=v1.2.3
if MODE=api-error "${render[@]}" 2>/dev/null; then exit 1; fi
if MODE=unverified "${render[@]}" 2>/dev/null; then exit 1; fi
cmp website/index.html "$page"
"${render[@]}"
command=$(python3 - "$page" <<'PY'
import html
from pathlib import Path
import re
import sys

page = Path(sys.argv[1]).read_text()
assert "docs/installation.md#verified-releases" in page
# The copy button reads the code element's textContent.
print(html.unescape(re.search(r'<code id="commands">([^<]+)</code>', page).group(1)))
PY
)
TMPDIR="$tmp/downloads" bash -c "$command"
[[ $(cat "$RAN") == "$TAG" && -z $(ls -A "$tmp/downloads") ]]
rm "$RAN"
echo '# altered after publication' >> "$INSTALLER"
if TMPDIR="$tmp/downloads" bash -c "$command"; then exit 1; fi
[[ ! -e $RAN && -z $(ls -A "$tmp/downloads") ]]
echo 'Release command checks passed.'
