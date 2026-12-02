#!/usr/bin/env bash
# Install a published hdrop release on a Linux VPS.
# hdrop: supports-piped-install
# Bash must parse this whole group before a streamed download can change the VPS.
{
set -euo pipefail

die() { echo "$*" >&2; exit 1; }
usage() { echo 'Usage: bash install-release.sh [vX.Y.Z] [INSTALL_DIR]'; }
if [[ ${1:-} == --help || ${1:-} == -h ]]; then usage; exit; fi
if (( $# > 2 )); then usage >&2; exit 2; fi

repo=ZitaneLabs/hdrop
releases=https://github.com/$repo/releases
tag=${1:-}
destination=${2:-./hdrop}
minimum_gh=2.102.0
gh_release='^gh version ([0-9]+\.[0-9]+\.[0-9]+)([+][[:alnum:].-]+)?([[:space:]]|$)'
if ! gh_version=$(gh --version 2>/dev/null) || [[ ! $gh_version =~ $gh_release ]] ||
   ! printf '%s\n' "$minimum_gh" "${BASH_REMATCH[1]}" | sort -V -C; then
    die "Install stable GitHub CLI (gh) $minimum_gh or newer from GitHub's apt repository: https://github.com/cli/cli/blob/trunk/docs/install_linux.md"
fi
fetch=(curl --proto '=https' --proto-redir '=https' --fail --silent --show-error --location --retry 3)
if [[ -z $tag ]]; then
    latest=$("${fetch[@]}" --output /dev/null --write-out '%{url_effective}' "$releases/latest")
    [[ $latest == "$releases/tag/"* ]] || die 'No published stable hdrop release found.'
    tag=${latest#"$releases/tag/"}
fi
number='(0|[1-9][0-9]*)'
[[ $tag =~ ^v$number\.$number\.$number$ ]] || die "Expected a stable release tag (vX.Y.Z), got: $tag"
dir=$(realpath -ms -- "$destination")
[[ $dir != / && $dir == "$(realpath -m -- "$destination")" ]] ||
    die 'Choose a dedicated installation directory. Neither it nor its parent directories may be symlinks.'

tmp=$(mktemp -d)
stage=
cleanup() {
    rm -rf -- "$tmp"
    if [[ -n $stage ]]; then rm -rf -- "$stage"; fi
}
trap cleanup EXIT
archive=$tmp/hdrop-deploy.tar.gz
proof=$tmp/hdrop-deploy.sigstore.json
"${fetch[@]}" --output "$archive" "$releases/download/$tag/hdrop-deploy.tar.gz"
"${fetch[@]}" --output "$proof" "$releases/download/$tag/hdrop-deploy.sigstore.json"
gh attestation verify "$archive" --bundle "$proof" --repo "$repo" \
    --signer-workflow "$repo/.github/workflows/release.yml" --source-ref "refs/tags/$tag" --deny-self-hosted-runners

mkdir "$tmp/payload"
tar --no-same-owner --same-permissions -xzf "$archive" -C "$tmp/payload"
[[ -z $(find "$tmp/payload" ! -type d ! -type f -print -quit) &&
   -f $tmp/payload/scripts/vps-install.sh && -f $tmp/payload/docker-compose.yml &&
   -f $tmp/payload/release.env && $(head -n 1 "$tmp/payload/release.env") == "HDROP_RELEASE_TAG=$tag" ]] ||
    die "Invalid deployment bundle for $tag."

mkdir -p -- "$dir"
cd -- "$dir"
exec 9< .
flock -n 9 || die "Another hdrop installation is active in $dir."
for file in .releases docker-compose.yml .env; do
    [[ ! -L $file ]] || die "Refusing symlink at $dir/$file."
done
[[ ! -e .git && ! -L .git ]] || die 'Choose an installation directory outside the source checkout.'
pointer='^include: \[\./\.releases/(v[0-9]+\.[0-9]+\.[0-9]+)/docker-compose\.yml\]$'
if [[ -e docker-compose.yml ]]; then
    [[ -f docker-compose.yml && $(<docker-compose.yml) =~ $pointer && -d .releases ]] ||
        die 'Refusing to overwrite an unmanaged or locally edited docker-compose.yml.'
elif [[ -n $(find . -mindepth 1 -maxdepth 1 ! -name .releases -print -quit) ]]; then
    die 'Choose an empty directory or an existing hdrop release installation.'
fi

action=--start
setup_input=0
if [[ -f .env ]]; then
    action=--update
elif [[ -z ${BASH_SOURCE[0]:-} ]]; then
    # Bash is reading the installer from stdin. Give the wizard the SSH terminal.
    [[ -t 1 ]] && exec {setup_input}</dev/tty ||
        die 'First-time setup needs an interactive terminal. Run this command in your SSH session.'
fi

mkdir -p .releases
payload=.releases/$tag
stage=$(mktemp -d "$dir/.releases/.install.XXXXXXXX")
if [[ -e $payload || -L $payload ]]; then
    [[ -d $payload && ! -L $payload ]] && diff --no-dereference -qr "$tmp/payload" "$payload" ||
        die "The installed files for $tag differ from the verified release."
else
    mv -- "$tmp/payload" "$stage/payload"
    mv -T -- "$stage/payload" "$payload"
fi
# One rename selects all versioned files; .env, override mounts and project volumes stay at the root.
printf 'include: [./.releases/%s/docker-compose.yml]\n' "$tag" > "$stage/compose.yml"
mv -T -- "$stage/compose.yml" docker-compose.yml
HDROP_INSTALL_DIR=$dir bash "$payload/scripts/vps-install.sh" "$action" <&"$setup_input"
}
