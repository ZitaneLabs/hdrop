#!/usr/bin/env python3
"""Enable release installs on Pages after verifying the latest stable installer."""
import hashlib
import html
from pathlib import Path
import re
import subprocess
import sys
import tempfile

repo = "ZitaneLabs/hdrop"
page = Path(sys.argv[1])
tag = subprocess.check_output([
    "gh", "repo", "view", repo, "--json", "latestRelease", "--jq", ".latestRelease.tagName // empty",
], text=True).strip()
if not tag:
    # A successful query with no published release keeps the checked-in Git install.
    sys.exit(0)
number = r"(?:0|[1-9][0-9]*)"
if not re.fullmatch(rf"v{number}\.{number}\.{number}", tag):
    sys.exit(f"Unexpected latest release tag: {tag}")

with tempfile.TemporaryDirectory() as staging:
    subprocess.run([
        "gh", "release", "download", tag, "--repo", repo,
        "--pattern", "install.sh", "--pattern", "hdrop-deploy.sigstore.json",
    ], check=True, cwd=staging)
    subprocess.run([
        "gh", "attestation", "verify", "install.sh", "--repo", repo,
        "--bundle", "hdrop-deploy.sigstore.json", "--source-ref", f"refs/tags/{tag}",
        "--signer-workflow", f"{repo}/.github/workflows/release.yml", "--deny-self-hosted-runners",
    ], check=True, cwd=staging)
    installer = Path(staging, "install.sh").read_bytes()
    digest = hashlib.sha256(installer).hexdigest()
    quick_supported = b"# hdrop: supports-piped-install" in installer.splitlines()

command = f"""( installer=$(mktemp) && trap 'rm -f -- "$installer"' EXIT &&
  curl -fsSLo "$installer" https://github.com/{repo}/releases/download/{tag}/install.sh &&
  printf '{digest}  %s\\n' "$installer" | sha256sum --check --status &&
  bash "$installer" {tag} )"""
verified_code = '<code id="verified-command">'
replacements = {
    verified_code + '</code>': verified_code + html.escape(command, quote=False) + '</code>',
    'value="verified" disabled': 'value="verified"' if quick_supported else 'value="verified" checked',
    'value="source" checked': 'value="source"',
}
if quick_supported:
    replacements['value="quick" disabled'] = 'value="quick" checked'

source = page.read_text(encoding="utf-8")
for marker, replacement in replacements.items():
    if source.count(marker) != 1:
        sys.exit(f"Expected one {marker!r} in the website template")
    source = source.replace(marker, replacement)
page.write_text(source, encoding="utf-8")
