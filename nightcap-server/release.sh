#!/usr/bin/env bash
# One server release. Everything is built and checked first; then, in this order:
#   1. the private extensions bundle and its signature (named by version, so older servers ignore them);
#   2. the public image on Docker Hub (checked to hold no private code) as :<version>, then :latest (no other tags);
#   3. server.json in each releases repo raised to this server's version (VERSION in nightcap/version.py).
# The private half comes from nightcap-server/release.local.env, which git ignores (see release.env.example):
# without it, only the public image and the public server.json are released.
#
#   nightcap-server/release.sh                  builds and checks everything, publishes nothing
#   nightcap-server/release.sh --go             publishes
#   nightcap-server/release.sh --go --deploy    and updates the server named in release.local.env
#
# Needs docker (buildx, logged in to Docker Hub), gh (signed in), node (nightcap-web's packages
# installed), and for the private half Python with cryptography and gcloud. Never prints a token,
# a private key or a private file's contents.
set -euo pipefail

PUBLIC_REPO=chiragd03/nightcap
IMAGE=docker.io/chiragdahiya3/nightcap

GO=0; DEPLOY=0
for a in "$@"; do
  case "$a" in
    --go) GO=1 ;;
    --deploy) DEPLOY=1 ;;
    *) echo "Unknown option: $a" >&2; exit 2 ;;
  esac
done
[ "$DEPLOY" = 1 ] && [ "$GO" = 0 ] && { echo "--deploy needs --go" >&2; exit 2; }

ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"
say() { printf '\n== %s\n' "$*"; }
fail() { printf 'Stopped: %s\n' "$*" >&2; exit 1; }

VERSION=$(sed -n 's/^VERSION = "\(.*\)"$/\1/p' nightcap-server/nightcap/version.py)
[ -n "$VERSION" ] || fail "no VERSION in nightcap-server/nightcap/version.py"
COMMIT=$(git rev-parse --short HEAD)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# The private half, if this machine has it: PRIVATE_REPO, BUNDLE_FILES ("name-in-bundle=path" pairs),
# SIGNING_KEY (a private key file, kept outside every repo), PYTHON, and for --deploy PROJECT, REGION, SERVICE
# (and APP_RELEASES, where the server's TVs get their app updates: PRIVATE_REPO when not set).
PRIVATE=0
LOCAL=nightcap-server/release.local.env
if [ -f "$LOCAL" ]; then
  # shellcheck disable=SC1090
  . "$LOCAL"
  PRIVATE=1
fi
[ "$DEPLOY" = 1 ] && [ "$PRIVATE" = 0 ] && fail "--deploy needs $LOCAL"
BUNDLE="extensions-$VERSION.tar.gz"
EXT_TAG="extensions-v$VERSION"

# ---------- 1. Build and check everything (nothing published) ----------
say "Checks: server $VERSION at $COMMIT"
[ -z "$(git status --porcelain -- . ':!nightcap-tvweb/out')" ] || fail "uncommitted changes: commit or stash them first"
command -v gh >/dev/null && gh auth status >/dev/null 2>&1 || fail "gh isn't signed in"
command -v docker >/dev/null || fail "docker isn't installed"
for repo in "$PUBLIC_REPO" ${PRIVATE_REPO:+"$PRIVATE_REPO"}; do
  gh api "repos/$repo/contents/server.json" >/dev/null 2>&1 || fail "$repo has no server.json"
done

# The public apps take nothing from src/private.
(cd nightcap-web && npm run -s check:public) >/dev/null || fail "the public web or TV build would contain private code"
echo "Public web and TV builds: no private code"

say "Building the public image"
docker buildx build --platform linux/amd64 --provenance=false -f nightcap-server/Dockerfile \
  -t "$IMAGE:$VERSION" --load . >/dev/null
docker run --rm --platform linux/amd64 --entrypoint sh "$IMAGE:$VERSION" -c 'test ! -e /app/nightcap/private' \
  || fail "the image contains nightcap/private"
echo "Image built: no private folder"

if [ "$PRIVATE" = 1 ]; then
  say "Building the private bundle $BUNDLE"
  [ -n "${PRIVATE_REPO:-}" ] && [ -n "${BUNDLE_FILES:-}" ] && [ -n "${SIGNING_KEY:-}" ] || fail "$LOCAL needs PRIVATE_REPO, BUNDLE_FILES and SIGNING_KEY"
  KEY_FILE=$(eval echo "$SIGNING_KEY")
  test -e "$KEY_FILE" || fail "no signing key at $SIGNING_KEY"
  PY=${PYTHON:-python3}
  "$PY" -c 'import cryptography' 2>/dev/null || fail "$PY has no cryptography: set PYTHON in $LOCAL"
  (cd nightcap-web && npm run -s build:extension) >/dev/null || fail "npm run build:extension failed"
  mkdir -p "$WORK/bundle"
  names=()
  for pair in $BUNDLE_FILES; do
    name=${pair%%=*}; path=${pair#*=}
    test -e "$path" || fail "a bundle file is missing: $name"
    mkdir -p "$WORK/bundle/$(dirname "$name")"
    cp "$path" "$WORK/bundle/$name"
    names+=("$name")
  done
  chmod -R a+rX "$WORK/bundle"
  (cd "$WORK/bundle" && COPYFILE_DISABLE=1 tar -czf "$WORK/$BUNDLE" "${names[@]}")
  # Signed as the server checks it (extensions.signed: the bundle with its name before it), then
  # checked with the public key, the same way. Prints only the public key.
  # (The server's settings module wants a TMDB key to load: a placeholder, only to import signed() from it.)
  PUBLIC_KEY=$(TMDB_API_KEY=unused PYTHONPATH=nightcap-server "$PY" - "$KEY_FILE" "$WORK/$BUNDLE" "$VERSION" <<'PY'
import base64, sys
from cryptography.hazmat.primitives import serialization
from nightcap.extensions import signed
key_path, bundle_path, version = sys.argv[1:]
key = serialization.load_pem_private_key(open(key_path, "rb").read(), password=None)
data = open(bundle_path, "rb").read()
signature = key.sign(signed(data, version))
key.public_key().verify(signature, signed(data, version))
open(bundle_path + ".sig", "wb").write(signature)
raw = key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
print(base64.b64encode(raw).decode())
PY
) || fail "signing the bundle failed"
  echo "Bundle signed and checked. Its public key (NIGHTCAP_EXTENSIONS_KEY): $PUBLIC_KEY"
fi

if [ "$GO" = 0 ]; then
  say "Built and checked; nothing published (run with --go to publish)"
  exit 0
fi

# ---------- 2. Publish ----------
if [ "$PRIVATE" = 1 ]; then
  say "Private bundle"
  if gh release view "$EXT_TAG" -R "$PRIVATE_REPO" >/dev/null 2>&1; then
    gh release upload "$EXT_TAG" -R "$PRIVATE_REPO" "$WORK/$BUNDLE" "$WORK/$BUNDLE.sig" --clobber >/dev/null
    echo "Replaced $BUNDLE and its signature in $EXT_TAG"
  else
    gh release create "$EXT_TAG" -R "$PRIVATE_REPO" --latest=false --title "Server extensions $VERSION" \
      --notes "Extensions for server $VERSION." "$WORK/$BUNDLE" "$WORK/$BUNDLE.sig" >/dev/null
    echo "Created $EXT_TAG with $BUNDLE and its signature"
  fi
fi

say "Public image"
docker push -q "$IMAGE:$VERSION" >/dev/null
docker buildx imagetools create -t "$IMAGE:latest" "$IMAGE:$VERSION" >/dev/null
DIGEST=$(docker buildx imagetools inspect --raw "$IMAGE:$VERSION" | shasum -a 256 | cut -d' ' -f1)
echo "Pushed $IMAGE:$VERSION (sha256:$DIGEST, from $COMMIT); latest points to it"

say "server.json -> $VERSION"
for repo in "$PUBLIC_REPO" ${PRIVATE_REPO:+"$PRIVATE_REPO"}; do
  current=$(gh api "repos/$repo/contents/server.json" --jq '.content' | base64 -d | python3 -c 'import json,sys; print(json.load(sys.stdin).get("version",""))')
  if [ "$current" = "$VERSION" ]; then echo "$repo: already $VERSION"; continue; fi
  sha=$(gh api "repos/$repo/contents/server.json" --jq '.sha')
  body=$(printf '{"version": "%s"}\n' "$VERSION" | base64)
  gh api -X PUT "repos/$repo/contents/server.json" -f message="Server $VERSION" -f content="$body" -f sha="$sha" >/dev/null
  echo "$repo: $current -> $VERSION"
done

# ---------- --deploy: the server named in release.local.env ----------
if [ "$DEPLOY" = 1 ]; then
  say "Deploy"
  [ -n "${PROJECT:-}" ] && [ -n "${REGION:-}" ] && [ -n "${SERVICE:-}" ] || fail "$LOCAL needs PROJECT, REGION and SERVICE"
  # (By digest: Cloud Run copies Docker Hub images through its mirror, which can take a few tries.)
  deployed=0
  for i in $(seq 1 12); do
    if out=$(gcloud run services update "$SERVICE" --project "$PROJECT" --region "$REGION" --container=server \
        --image="$IMAGE@sha256:$DIGEST" \
        --update-env-vars="NIGHTCAP_EXTENSIONS_REPO=$PRIVATE_REPO,NIGHTCAP_EXTENSIONS_KEY=$PUBLIC_KEY,APP_RELEASES=${APP_RELEASES:-$PRIVATE_REPO}" 2>&1); then
      deployed=1; break
    fi
    echo "$out" | grep -qE "not found|Container import failed" || fail "the update was refused"
    echo "The image isn't there yet (try $i); waiting"
    sleep 45
  done
  [ "$deployed" = 1 ] || fail "the server never got the image"
  url=$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" --format='value(status.url)')
  [ "$(curl -s -o /dev/null -w '%{http_code}' "$url/ready")" = 200 ] || fail "the server isn't ready"
  echo "Deployed; check its log for \"Extensions $VERSION loaded\""
fi

say "Done: server $VERSION ($COMMIT)"
