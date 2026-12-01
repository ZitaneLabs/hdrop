#!/usr/bin/env python3
"""Render the Pages install command from the latest published release."""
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
    digest = hashlib.sha256(Path(staging, "install.sh").read_bytes()).hexdigest()

command = f"""( installer=$(mktemp) && trap 'rm -f -- "$installer"' EXIT &&
  curl -fsSLo "$installer" https://github.com/{repo}/releases/download/{tag}/install.sh &&
  printf '{digest}  %s\\n' "$installer" | sha256sum --check --status &&
  bash "$installer" {tag} )"""
guide = (f'Requires stable GitHub CLI (<code>gh</code>) 2.102.0 or newer. <a href="https://github.com/{repo}'
         '/blob/main/docs/installation.md#verified-releases">Release setup guide</a>')
source = page.read_text()
source, commands = re.subn(r'(<code id="commands">).*?(</code>)',
                           lambda m: m[1] + html.escape(command, quote=False) + m[2], source, flags=re.S)
source, guides = re.subn(r'<a id="setup-guide" [^>]+>[^<]+</a>', guide, source)
if (commands, guides) != (1, 1):
    sys.exit("Expected one install command and setup guide in the website template")
page.write_text(source)
