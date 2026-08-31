#!/usr/bin/env bash
#
# Draws the iOS launch screens.
#
# iOS will not compose one for us: it reads neither the manifest's background_color nor its icons
# for this, and a home-screen app with no `apple-touch-startup-image` matching the device it is on
# launches into a blank screen. So every screen size gets its own exact-pixel PNG, and the ones this
# writes are the app's own launch state — the go-green crook over the shell colour, the wordmark in
# the app's mono face under it — so that the launch screen and the first frame of the app are the
# same picture.
#
# The match is by exact device pixels, which is the weakness of the whole scheme: a phone whose size
# is not in the list below gets no launch image at all and falls back to a blank one. Adding a size
# is one line here and one `<link>` in index.html.
#
# Needs `rsvg-convert` (librsvg), `magick` (ImageMagick) and `woff2_decompress` (woff2) on PATH.

set -euo pipefail

cd "$(dirname "$0")/.."

readonly FIELD='#07090a'  # --color-bg, and the manifest's background_color
readonly INK='#eaf3f0'    # --color-text
readonly FONT='node_modules/@fontsource/space-mono/files/space-mono-latin-700-normal.woff2'

# Every iPhone size Crook is drawn for, in device pixels, portrait. The manifest locks the app to
# portrait, so there are no landscape counterparts to write.
readonly SIZES=(
  640x1136   # SE (1st gen)
  750x1334   # SE (2nd, 3rd gen), 6/7/8
  1125x2436  # X, XS, 11 Pro, 12 mini, 13 mini
  1242x2208  # 8 Plus
  828x1792   # XR, 11
  1242x2688  # XS Max, 11 Pro Max
  1170x2532  # 12, 12 Pro, 13, 13 Pro, 14
  1284x2778  # 12 Pro Max, 13 Pro Max, 14 Plus
  1179x2556  # 14 Pro, 15, 15 Pro, 16
  1290x2796  # 14 Pro Max, 15 Plus, 15 Pro Max, 16 Plus
  1206x2622  # 16 Pro
  1320x2868  # 16 Pro Max
)

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# The wordmark is set in the face the app itself uses, which ships as woff2 inside node_modules and
# is not installed on the system. Unpacked to a ttf here rather than anywhere permanent: it is a
# build input, not an asset.
cp "$FONT" "$work/wordmark.woff2"
woff2_decompress "$work/wordmark.woff2" >/dev/null
rsvg-convert -w 1024 -h 1024 public/splash-mark.svg -o "$work/mark.png"

mkdir -p public/splash

for size in "${SIZES[@]}"; do
  width=${size%x*}
  # Every measurement is a fraction of the device's width, so the lockup is the same size in the
  # hand on a 2x SE as on a 3x Pro Max rather than the same number of pixels.
  mark=$((width * 185 / 1000))
  point=$((width * 38 / 1000))
  magick -size "$size" "xc:$FIELD" \
    \( "$work/mark.png" -resize "${mark}x${mark}" \) \
    -gravity center -geometry "+0-$((width * 93 / 1000))" -composite \
    -font "$work/wordmark.ttf" -pointsize "$point" -kerning "$((point * 2 / 10))" -fill "$INK" \
    -gravity center -annotate "+$((width * 3 / 1000))+$((width * 76 / 1000))" 'CROOK' \
    -strip "public/splash/splash-$size.png"
  echo "public/splash/splash-$size.png"
done
