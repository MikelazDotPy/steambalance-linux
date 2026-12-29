#!/bin/bash
# Keep upstream build code separate from personal files and the Steam session.
set -euo pipefail
work=$1
bun=$2
version=$3
base=(bwrap --unshare-all --die-with-parent --new-session --clearenv
  --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/bin /bin
  --dev /dev --proc /proc --tmpfs /tmp --dir /home/build
  --ro-bind "$bun" /tools/bun --bind "$work" /build
  --setenv HOME /home/build --setenv PATH /tools:/usr/bin
  --setenv SB_PRODUCTION 1 --setenv SB_FRAMEWORK_VERSION "$version"
  --setenv BUN_INSTALL_CACHE_DIR /build/.cache)
for repo in booster-framework booster-plugins; do
  "${base[@]}" --share-net --ro-bind /etc/ssl /etc/ssl --ro-bind /etc/resolv.conf /etc/resolv.conf \
    --chdir "/build/$repo" -- /tools/bun install --frozen-lockfile --ignore-scripts --no-progress
done
cd "$work"
for dir in booster-framework booster-plugins/packages/booster-*; do
  "${base[@]}" --chdir "/build/$dir" -- /tools/bun run build.ts
done
