#!/bin/sh
# Builds bin/sc-audio-tap, the co-op audio capture helper (macOS only), as a
# universal binary. Skipped elsewhere: co-op audio streaming is macOS-only.
set -e
cd "$(dirname "$0")/.."
if [ "$(uname)" != "Darwin" ]; then
    echo "sc-audio-tap: skipped (macOS only)"
    exit 0
fi
mkdir -p bin
tmp=$(mktemp -d)
for arch in arm64 x86_64; do
    swiftc -O -swift-version 5 -target "$arch-apple-macos14.2" \
        -o "$tmp/sc-audio-tap-$arch" native/sc-audio-tap.swift
done
lipo -create -output bin/sc-audio-tap "$tmp/sc-audio-tap-arm64" "$tmp/sc-audio-tap-x86_64"
rm -rf "$tmp"
echo "built bin/sc-audio-tap"
