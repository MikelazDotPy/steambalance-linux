#!/bin/bash
set -euo pipefail
root=$1
bun=$2
bundle=$3
version=$4
exec bwrap --unshare-all --die-with-parent --new-session --clearenv \
  --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/bin /bin \
  --dev /dev --proc /proc --tmpfs /tmp --ro-bind "$bun" /bun \
  --ro-bind "$root/src" /app/src --ro-bind "$root/package.json" /app/package.json \
  --ro-bind "$bundle" /fixture/framework.js \
  --ro-bind "$root/tools/check-framework.mjs" /app/tools/check-framework.mjs \
  --chdir /app -- /bun /app/tools/check-framework.mjs "$version"
