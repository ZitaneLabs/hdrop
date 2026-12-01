#!/usr/bin/env bash
set -euo pipefail

die() { echo "$*" >&2; exit 1; }

usage() {
    echo 'Usage: ./scripts/vps-install.sh [--start | --update]'
    echo 'Configure a single VPS. Add --start to start hdrop and check its public HTTPS endpoint.'
    echo 'Use --update with an existing .env to deploy the current release bundle or refresh a source build.'
}

action=${1:-}
if (( $# > 1 )); then usage >&2; exit 2; fi
case "$action" in
    --start|--update|'') ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
esac

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
source scripts/vps-docker.sh

if [[ -f release.env ]]; then
    mapfile -t release < release.env
    [[ ${#release[@]} == 2 &&
       ${release[0]} =~ ^HDROP_RELEASE_TAG=v[0-9]+\.[0-9]+\.[0-9]+$ &&
       ${release[1]} =~ ^HDROP_WIZARD_IMAGE=ghcr\.io/[a-z0-9._-]+/hdrop-env@sha256:[0-9a-f]{64}$ ]] ||
        die 'Invalid release.env. Reinstall the verified release bundle.'
    release_tag=${release[0]#*=}
    wizard_image=${release[1]#*=}
    port_probe_image=$wizard_image
else
    [[ -f backend/hdrop-env/Dockerfile ]] || die 'Missing release.env or hdrop sources. Reinstall the verified bundle or use a complete checkout.'
    release_tag=
    wizard_image=hdrop-env:vps
    port_probe_image=caddy:2-alpine
fi

# The release downloader keeps each payload versioned and all operator state at a stable root.
retry='rerun ./scripts/vps-install.sh --start'
if [[ -n ${HDROP_INSTALL_DIR:-} ]]; then
    [[ -n $release_tag && $(pwd -P) == "$HDROP_INSTALL_DIR/.releases/$release_tag" ]] ||
        die 'HDROP_INSTALL_DIR must point to the installation containing this versioned release.'
    cd -- "$HDROP_INSTALL_DIR"
    retry='repeat the verified release install command with the same tag and installation directory'
elif [[ -n $release_tag && $(pwd -P) == */.releases/"$release_tag" ]]; then
    die 'Use the verified release install command from the original parent directory.'
fi

if [[ $action == --update && ! -f .env ]]; then
    echo 'Update requires an existing .env. Run ./scripts/vps-install.sh --start for first-time setup.' >&2
    exit 1
fi
if [[ ! -f .env && ( ! -t 0 || ! -t 1 ) ]]; then
    echo 'First-time setup needs an interactive terminal. Run this command in your SSH session.' >&2
    exit 1
fi

ensure_docker
security_options=$("${docker_cmd[@]}" info --format '{{json .SecurityOptions}}')
if [[ -n $action && $security_options == *rootless* ]]; then
    vps_check_rootless_ports "$port_probe_image"
fi
umask 077
setup_dir=$(mktemp -d "$PWD/.hdrop-setup.XXXXXXXX")
cleanup() {
    rm -f -- "$setup_dir/.env" "$setup_dir/network.env"
    rmdir -- "$setup_dir"
}
trap cleanup EXIT

# Apply VPS networking to older .env files too. Explicit settings in .env take precedence.
printf '%s\n' HDROP_IPV6=true HDROP_BUILD_NETWORK=host > "$setup_dir/network.env"
compose=("${docker_cmd[@]}" compose -f docker-compose.yml --env-file "$setup_dir/network.env")
if [[ -n ${HDROP_INSTALL_DIR:-} && -f docker-compose.override.yml ]]; then
    compose+=(-f docker-compose.override.yml)
fi
if [[ -f .env ]]; then
    echo 'Reusing .env and the existing service volumes.'
else
    echo 'Use a public hostname pointing to this VPS. Allow inbound TCP 80 and 443 for HTTPS.'
    while true; do
        read -r -p 'Enable IPv6 VPS networking? [Y/n] ' answer
        case "${answer,,}" in
            ''|y|yes) ipv6=true; build_network=host; break ;;
            n|no) ipv6=false; build_network=default; break ;;
            *) echo 'Enter y or n.' ;;
        esac
    done

    if [[ -n $release_tag ]]; then
        echo "Pulling the configuration wizard for $release_tag..."
        "${docker_cmd[@]}" pull "$wizard_image"
    else
        echo 'Building the configuration wizard...'
        "${docker_cmd[@]}" buildx build --load --network "$build_network" -f backend/hdrop-env/Dockerfile \
            -t "$wizard_image" backend
    fi
    wizard_user="$(id -u):$(id -g)"
    if [[ $security_options == *rootless* ]]; then
        wizard_user=0:0  # Root inside rootless Docker maps to the invoking user on the host.
    fi
    "${docker_cmd[@]}" run --rm -it --pull never --network none --user "$wizard_user" \
        -v "$setup_dir:/output" "$wizard_image" --vps --output /output/.env
    printf '\nHDROP_IPV6=%s\n' "$ipv6" >> "$setup_dir/.env"
    if [[ -z $release_tag ]]; then printf 'HDROP_BUILD_NETWORK=%s\n' "$build_network" >> "$setup_dir/.env"; fi
    "${compose[@]}" --env-file "$setup_dir/.env" config --quiet
    # Publish a complete config without replacing credentials from another concurrent setup.
    ln -- "$setup_dir/.env" .env
    echo 'Saved the configuration to .env.'
fi

compose+=(--env-file .env)
"${compose[@]}" config --quiet
if [[ -z $action ]]; then
    echo 'To start hdrop, run ./scripts/vps-install.sh --start'
    exit 0
fi

up_pull=(--pull never)
if [[ -n $release_tag ]]; then
    echo "Pulling service images for $release_tag..."
    "${compose[@]}" pull --policy always
elif [[ $action == --update ]]; then
    "${compose[@]}" pull --ignore-buildable --policy always
    "${compose[@]}" build --pull
else
    "${compose[@]}" build
    up_pull=()
fi
# Compose --wait fails immediately on an old unhealthy status. Start those
# containers again in dependency order after the new images are available.
unhealthy=$("${compose[@]}" ps --orphans=false --format '{{if eq .Health "unhealthy"}}{{.ID}}{{end}}' | sed '/^$/d')
if [[ -n $unhealthy ]]; then
    echo 'Restarting previously unhealthy hdrop containers.'
    mapfile -t containers <<< "$unhealthy"
    "${docker_cmd[@]}" stop "${containers[@]}"
fi
"${compose[@]}" up -d --no-build "${up_pull[@]}" --wait --wait-timeout 300 ||
    die "Startup failed. Check docker compose ps -a and docker compose logs, then $retry."
# Read only the deployed public URL and network setting. Compose sets CORS_ORIGIN to HDROP_PUBLIC_URL.
url=$("${compose[@]}" exec -T api printenv CORS_ORIGIN)
ipv6=$("${compose[@]}" exec -T api printenv HDROP_IPV6)
url=${url%/}
curl_args=(--noproxy '*' --proto '=https' --fail --silent --show-error --connect-timeout 5 --max-time 10)
case "${ipv6,,}" in true|1|t|yes|on) curl_args+=(-6) ;; esac
echo "Waiting for trusted HTTPS at $url ..."
if ! status=$(curl "${curl_args[@]}" --retry 18 --retry-all-errors --retry-delay 4 --retry-max-time 90 "$url/status") ||
   [[ $status != OK ]] ||
   ! home_code=$(curl "${curl_args[@]}" --output /dev/null --write-out '%{http_code}' "$url/") ||
   [[ $home_code != 200 ]]; then
    die "Services started, but the public check failed. Check DNS, TCP 80/443 and docker compose logs caddy, then $retry."
fi
echo "hdrop is ready at $url"
