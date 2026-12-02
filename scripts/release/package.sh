#!/usr/bin/env bash
# Assemble the VPS bundle from a tagged checkout on the Linux release runner.
set -euo pipefail

if [[ $# != 5 ]]; then
    echo "Usage: $0 VERSION OUTPUT_DIR API_IMAGE@DIGEST WEB_IMAGE@DIGEST WIZARD_IMAGE@DIGEST" >&2
    exit 2
fi

mkdir -p -- "$2"
output=$(cd -- "$2" && pwd)
stage=$(mktemp -d "$output/.hdrop-deploy.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."

# Only tracked runtime files belong in a release, even when packaging locally.
git archive HEAD -- docker-compose.yml scripts/vps-install.sh scripts/vps-docker.sh caddy/Caddyfile 'prometheus/*.yml' |
    tar -xf - -C "$stage"

/usr/bin/python3 - "$stage" "$1" "$3" "$4" "$5" <<'PY'
import json
import re
import subprocess
import sys
from pathlib import Path

import yaml

stage, version, api, web, wizard = sys.argv[1:]
number = r"(?:0|[1-9][0-9]*)"
if not re.fullmatch(rf"v{number}\.{number}\.{number}", version):
    sys.exit(f"Invalid stable release tag: {version}")

digest = r"sha256:[0-9a-f]{64}"
for name, image in (("api", api), ("web", web), ("env", wizard)):
    if not re.fullmatch(rf"ghcr\.io/zitanelabs/hdrop-{name}@{digest}", image):
        sys.exit(f"Expected a digest-pinned hdrop-{name} image: {image}")

compose_path = Path(stage, "docker-compose.yml")
compose = yaml.safe_load(compose_path.read_bytes())
services = compose["services"]
for name, image in (("api", api), ("web", web)):
    del services[name]["build"]
    services[name]["image"] = image

for name, service in services.items():
    if "build" in service:
        sys.exit(f"Release cannot build service {name} on the VPS")
    if name in ("api", "web"):
        continue
    image = service["image"]
    manifest = json.loads(subprocess.check_output([
        "docker", "buildx", "imagetools", "inspect", image, "--format", "{{json .Manifest}}",
    ]))
    platforms = [item.get("platform", {}) for item in manifest.get("manifests", [])]
    architectures = {p.get("architecture") for p in platforms if p.get("os") == "linux"}
    if not {"amd64", "arm64"} <= architectures or not re.fullmatch(digest, manifest["digest"]):
        sys.exit(f"Expected a Linux amd64/arm64 manifest index for {image}")
    service["image"] = image.split("@")[0] + "@" + manifest["digest"]

compose_path.write_text(yaml.safe_dump(compose, sort_keys=False))
Path(stage, "release.env").write_text(f"HDROP_RELEASE_TAG={version}\nHDROP_WIZARD_IMAGE={wizard}\n")
PY

# Stable archive bytes on reruns with the same inputs.
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --mode='u+rwX,go+rX,go-w' \
    -C "$stage" -cf - docker-compose.yml release.env caddy prometheus scripts |
    gzip -n > "$stage/hdrop-deploy.tar.gz"
mv -- "$stage/hdrop-deploy.tar.gz" "$output/hdrop-deploy.tar.gz"
