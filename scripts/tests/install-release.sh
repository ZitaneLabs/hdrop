#!/usr/bin/env bash
# Linux test: curl and gh stand in for GitHub, Compose config runs locally without a daemon.
set -euo pipefail
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
installer=$repo/scripts/install-release.sh
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
mkdir -p bin payload/{scripts,caddy}
export HDROP_TEST_DOWNLOADS=$work/downloads HDROP_TEST_VERIFY=$work/verified
cat > bin/curl <<'MOCK'
#!/usr/bin/env bash
set -eu
touch "$HDROP_TEST_DOWNLOADS/curl-called"
while [[ $1 != --output ]]; do shift; done
output=$2
url=${!#}
if [[ $url == https://github.com/ZitaneLabs/hdrop/releases/latest ]]; then
    printf 'https://github.com/ZitaneLabs/hdrop/releases/tag/v1.0.0'
else
    cp "$HDROP_TEST_DOWNLOADS/${url#https://github.com/ZitaneLabs/hdrop/releases/download/}" "$output"
fi
MOCK
cat > bin/gh <<'MOCK'
#!/usr/bin/env bash
set -eu
if [[ $1 == --version ]]; then
    version=${HDROP_TEST_GH_VERSION:-2.102.0}
    printf 'gh version %s (2026-01-01)\nhttps://github.com/cli/cli/releases/tag/v%s\n' "$version" "$version"
    exit
fi
[[ $1 == attestation && $2 == verify && $4 == --bundle && $6 == --repo && $7 == ZitaneLabs/hdrop &&
   $8 == --signer-workflow && $9 == ZitaneLabs/hdrop/.github/workflows/release.yml &&
   ${10} == --source-ref && ${11} == refs/tags/* && ${12} == --deny-self-hosted-runners ]]
[[ $(<"$5") == "$(sha256sum < "$3") ${11}" ]]
echo verified > "$HDROP_TEST_VERIFY"
MOCK
chmod +x bin/{curl,gh}
export PATH="$work/bin:$PATH"
cat > payload/scripts/vps-install.sh <<'FIXTURE'
#!/usr/bin/env bash
set -eu
[[ $(<"$HDROP_TEST_VERIFY") == verified ]]
cd "$HDROP_INSTALL_DIR"
echo "$1" >> calls
if [[ $1 == --start ]]; then
    if [[ -n ${HDROP_TEST_PROMPT:-} ]]; then
        [[ -t 0 && -t 1 ]]
        read -r answer
        [[ $answer == "$HDROP_TEST_PROMPT" ]]
    fi
    printf '%s\n' COMPOSE_PROFILES=bundled-postgres HDROP_SITE_ADDRESS=drop.example \
        HDROP_PUBLIC_URL=https://drop.example DATABASE_URL=postgres://postgres/hdrop > .env
fi
FIXTURE
# Render the real service layout. The packaging test covers substitution of pinned images.
cp "$repo/docker-compose.yml" payload/
touch payload/caddy/Caddyfile
bundle() {
    local tag=$1 dir=$work/downloads/$1
    mkdir -p "$dir"
    printf 'HDROP_RELEASE_TAG=%s\nHDROP_WIZARD_IMAGE=ghcr.io/zitanelabs/hdrop-env@sha256:%064x\n' "${2:-$tag}" 1 > payload/release.env
    tar -C payload -czf "$dir/hdrop-deploy.tar.gz" .
    printf '%s refs/tags/%s\n' "$(sha256sum < "$dir/hdrop-deploy.tar.gz")" "$tag" > "$dir/hdrop-deploy.sigstore.json"
}
reject() { if bash "$installer" "$@" > "$work/log" 2>&1; then echo "Unexpected installer success: $*" >&2; exit 1; fi; }
bundle v1.0.0
bundle v1.0.1
bundle v1.0.2 v1.0.0
bundle v1.0.3
if sed '$d' "$installer" | bash -s -- v1.0.0 partial > "$work/log" 2>&1; then exit 1; fi
[[ ! -e $HDROP_TEST_DOWNLOADS/curl-called && ! -e partial ]]
for version in 2.45.0 2.101.0 2.102.0-rc.1 unknown; do
    HDROP_TEST_GH_VERSION=$version reject
    grep -Fq '2.102.0 or newer' "$work/log"
    grep -Fq 'https://github.com/cli/cli/blob/trunk/docs/install_linux.md' "$work/log"
    [[ ! -e $HDROP_TEST_DOWNLOADS/curl-called && ! -e hdrop ]]
done
printf 'changed' >> downloads/v1.0.3/hdrop-deploy.tar.gz
for tag in v1.0.2 v1.0.3; do
    reject "$tag" pristine
    [[ ! -e pristine ]]
done

mkdir -p unrelated checkout/.git symlinks
touch unrelated/mine
ln -s unrelated linked
ln -s "$work/unrelated" symlinks/.releases
for target in unrelated checkout linked symlinks; do
    reject v1.0.0 "$target"
    [[ ! -e unrelated/.releases && ! -e checkout/.releases && ! -e unrelated/v1.0.0 ]]
done
reject v1.0.0 linked/nested
grep -Fq 'parent directories' "$work/log"
[[ ! -e unrelated/nested ]]

# Default latest and install-dir, explicit updates, and reruns preserve state.
export installer
if cat "$installer" | setsid --wait bash -s -- v1.0.0 headless > "$work/log" 2>&1; then exit 1; fi
grep -Fq 'First-time setup needs an interactive terminal' "$work/log"
[[ ! -e headless/docker-compose.yml ]]
printf 'wizard answer\n' | HDROP_TEST_PROMPT='wizard answer' script -qec 'cat "$installer" | bash' /dev/null > "$work/log"
[[ $(<hdrop/calls) == --start ]]
bash "$installer" v1.0.0 verified-install
[[ $(<verified-install/calls) == --start ]]
cp hdrop/.env original
cat > hdrop/docker-compose.override.yml <<'COMPOSE'
services:
  caddy:
    volumes:
      - ./ca.crt:/ca.crt:ro
COMPOSE
cp hdrop/docker-compose.override.yml override
HDROP_TEST_GH_VERSION=2.103.0 bash "$installer" v1.0.1 hdrop
cat "$installer" | setsid --wait bash -s -- v1.0.1 hdrop
[[ $(<hdrop/calls) == $'--start\n--update\n--update' && -d hdrop/.releases/v1.0.0 ]]
cmp original hdrop/.env
cmp override hdrop/docker-compose.override.yml
(
    cd hdrop
    unset COMPOSE_PROJECT_NAME COMPOSE_PROFILES HDROP_SITE_ADDRESS HDROP_PUBLIC_URL DATABASE_URL HDROP_IPV6
    # First-run config validation gets the wizard's temporary env file before .env exists.
    mv .env wizard.env
    docker compose -f docker-compose.yml -f docker-compose.override.yml --env-file wizard.env config --format json |
        python3 -c 'import json, os, sys
m = json.load(sys.stdin)
assert m["name"] == "hdrop" and m["volumes"]["postgres_data"]["name"] == "hdrop_postgres_data"
caddy = m["services"]["caddy"]
assert "postgres" in m["services"] and caddy["environment"]["HDROP_SITE_ADDRESS"] == "drop.example"
binds = {v["target"]: v["source"] for v in caddy["volumes"] if v["type"] == "bind"}
assert binds == {"/etc/caddy/Caddyfile": os.path.abspath(".releases/v1.0.1/caddy/Caddyfile"), "/ca.crt": os.path.abspath("ca.crt")}, binds'
    mv wizard.env .env
)
cp hdrop/docker-compose.yml pointer
reject v1.0.3 hdrop
[[ ! -e hdrop/.releases/v1.0.3 ]]
cmp pointer hdrop/docker-compose.yml
echo changed >> hdrop/.releases/v1.0.1/release.env
reject v1.0.1 hdrop
cmp pointer hdrop/docker-compose.yml
(cd hdrop && exec 8< . && flock -n 8 && reject v1.0.0 .)
cmp pointer hdrop/docker-compose.yml
echo '# operator edit' >> hdrop/docker-compose.yml
reject v1.0.0 hdrop
grep -Fxq '# operator edit' hdrop/docker-compose.yml
echo 'Release install, update and verification checks passed.'
