#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir "$tmp/bin"
export PATH="$tmp/bin:$PATH"
export INDEX_DIGEST="sha256:$(printf 'a%.0s' {1..64})"
cat > "$tmp/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ $1 == buildx && $2 == imagetools && $3 == inspect && $5 == --format && $6 == '{{json .Manifest}}' ]]
printf '{"digest":"%s","manifests":[{"platform":{"os":"linux","architecture":"amd64"}},{"platform":{"os":"linux","architecture":"%s"}}]}\n' \
    "$INDEX_DIGEST" "${SECOND_ARCH:-arm64}"
MOCK
chmod +x "$tmp/bin/docker"

api=ghcr.io/zitanelabs/hdrop-api@sha256:$(printf '1%.0s' {1..64})
web=ghcr.io/zitanelabs/hdrop-web@sha256:$(printf '2%.0s' {1..64})
env_image=ghcr.io/zitanelabs/hdrop-env@sha256:$(printf '3%.0s' {1..64})
package=(bash scripts/release/package.sh v1.2.3 "$tmp/out" "$api" "$web")
archive=$tmp/out/hdrop-deploy.tar.gz
"${package[@]}" "$env_image"

/usr/bin/python3 - "$archive" "$api" "$web" "$env_image" <<'PY'
import os
import subprocess
import sys
import tarfile

import yaml

archive, api, web, wizard = sys.argv[1:]
expected = yaml.safe_load(subprocess.check_output(["git", "show", "HEAD:docker-compose.yml"]))
for name, service in expected["services"].items():
    if name in ("api", "web"):
        service.pop("build")
        service["image"] = {"api": api, "web": web}[name]
    else:
        service["image"] = service["image"].split("@")[0] + "@" + os.environ["INDEX_DIGEST"]

with tarfile.open(archive, "r:gz") as tar:
    files = {m.name for m in tar if not m.isdir()}
    configs = subprocess.check_output(["git", "ls-tree", "-r", "--name-only", "HEAD", "prometheus"], text=True).splitlines()
    assert files == {"docker-compose.yml", "release.env", "caddy/Caddyfile", "scripts/vps-install.sh",
                     "scripts/vps-docker.sh", *(p for p in configs if p.endswith(".yml"))}, files
    assert tar.getmember("scripts/vps-install.sh").mode & 0o111
    assert yaml.safe_load(tar.extractfile("docker-compose.yml")) == expected
    assert tar.extractfile("release.env").read().decode() == f"HDROP_RELEASE_TAG=v1.2.3\nHDROP_WIZARD_IMAGE={wizard}\n"
PY

# Repeated packaging is byte-for-byte stable; failed inputs leave the good bundle intact.
before=$(sha256sum "$archive")
"${package[@]}" "$env_image"
[[ $(sha256sum "$archive") == "$before" ]]
if SECOND_ARCH=386 "${package[@]}" "$env_image"; then exit 1; fi
if "${package[@]}" ghcr.io/zitanelabs/hdrop-env:latest; then exit 1; fi
[[ $(sha256sum "$archive") == "$before" ]]
echo 'Release packaging checks passed.'
