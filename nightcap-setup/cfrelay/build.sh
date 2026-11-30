#!/bin/sh
# Builds the relay's Cloudflare Worker for the tool to carry (it deploys it with Cloudflare's own tool,
# wrangler, on the owner's account): run it after the relay changes, and commit what it makes.
#   worker.js       nightcap-party/relay/worker.ts bundled into one file
#   wrangler.toml   nightcap-party/wrangler.relay.toml (the tool names it and sets its id and name)
#   wrangler-version  the wrangler the relay is tested with (nightcap-party/package.json)
set -eu
here=$(cd "$(dirname "$0")" && pwd)
party=$here/../../nightcap-party
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R "$party/relay" "$party/package.json" "$party/package-lock.json" "$party/wrangler.relay.toml" "$work/"
(cd "$work" && npm ci --silent && npx wrangler deploy --dry-run --outdir out --config wrangler.relay.toml >/dev/null)
cp "$work/out/worker.js" "$here/worker.js"
cp "$party/wrangler.relay.toml" "$here/wrangler.toml"
node -e 'process.stdout.write(require(process.argv[1]).devDependencies.wrangler + "\n")' "$party/package.json" > "$here/wrangler-version"
echo "Built: $(wc -c < "$here/worker.js") bytes, wrangler $(cat "$here/wrangler-version")"
