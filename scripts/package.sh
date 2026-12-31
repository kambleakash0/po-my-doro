#!/usr/bin/env bash
# Builds dist/po-my-doro-v<version>.zip with only the files the extension needs.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

FILES=(
    manifest.json background.js offscreen.html offscreen.js
    popup.html popup.css popup.js options.html LICENSE
    icons/icon16.png icons/icon48.png icons/icon128.png
    sounds/chime.mp3 sounds/clock.mp3 sounds/pre-end-chime.mp3
    fonts/roboto-latin.woff2 fonts/OFL.txt
)

missing=0
for f in "${FILES[@]}"; do
    if [ ! -f "$f" ]; then
        echo "error: missing file: $f" >&2
        missing=1
    fi
done
[ "$missing" -eq 0 ] || exit 1

if command -v node >/dev/null 2>&1; then
    version=$(node -p "require('./manifest.json').version")
else
    version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' manifest.json | head -n 1)
fi
case "$version" in ""|undefined|null) echo "error: could not read version from manifest.json" >&2; exit 1 ;; esac

mkdir -p dist
out="dist/po-my-doro-v${version}.zip"
rm -f "$out"
zip -X -q "$out" "${FILES[@]}"

size=$(wc -c < "$out" | tr -d ' ')
echo "Wrote $out ($size bytes, ${#FILES[@]} files)"
