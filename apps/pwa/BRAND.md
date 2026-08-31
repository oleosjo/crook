# Brand assets

`icon.svg`, `icon-maskable.svg` and `favicon.svg` are the sources — one crook
path, three framings (full-bleed, padded for launcher cropping, rounded square).
Edit those, then regenerate the raster sizes iOS and Android need:

```sh
cd apps/pwa/public
rsvg-convert -w 192 -h 192 icon.svg          -o icon-192.png
rsvg-convert -w 512 -h 512 icon.svg          -o icon-512.png
rsvg-convert -w 512 -h 512 icon-maskable.svg -o icon-maskable-512.png
rsvg-convert -w 180 -h 180 icon.svg          -o apple-touch-icon.png
rsvg-convert -w 32  -h 32  favicon.svg       -o /tmp/favicon-32.png
magick /tmp/favicon-32.png -define icon:auto-resize=32,16 favicon.ico
```

## Launch screens

`splash-mark.svg` is the fourth framing: the crook alone, on nothing, in go
green. It is a source only — nothing links to it — and it is what gets
composited onto the shell colour to make the iOS launch screens, which iOS will
not compose for us from the manifest the way Android does.

```sh
cd apps/pwa
./scripts/generate-splash.sh
```

That writes `public/splash/`, one exact-pixel PNG per iPhone size. A phone whose
size is not in the script's list launches into a blank screen instead, so new
hardware needs a size added there and a `<link>` added to `index.html`.

Keep the path in `src/components/icons.tsx` (`CrookMark`) in step with all of
these — it is the same crook drawn on the 24px icon grid.
