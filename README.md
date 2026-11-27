# PNG Squeeze — adaptive lossless PNG encoder

Entry for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty.

`main.ts` (Node 22, no dependencies, no network, deterministic) reads each
1280x720 RGBA screenshot from `/input/<id>/image.png` and writes the
smallest lossless PNG it can to `/output/<id>/image.png`.

How it works:

- Decodes the stored input PNG and analyses each image (opaque? grey? at
  most 256 distinct colours? a single fully-transparent key colour?).
- Tries every exact colour form: palette (ordered by count and by
  luminance), grey / grey+alpha, RGB / RGBA, with a tRNS key where it
  applies — fully transparent pixels keep their exact colour.
- For each form, tries filter strategies per row: fixed filters 0-4,
  minimum signed-sum, fewest distinct byte pairs, and brute force (each
  filter weighed by a real deflate of the row against the previous 32 KiB).
  Candidates are screened with a level-6 deflate (same top pick as level 9
  on the practice set, ~5x faster); the best three are re-deflated at
  level 9.
- The winner is then tried with several zlib settings (plain level 9,
  filtered strategy, filtered + memLevel 9) and with block-split streams
  (one dynamic Huffman table per segment, via sync flushes); the smallest
  stream wins.
- Writes a minimal PNG: IHDR, PLTE/tRNS only when needed, one IDAT, IEND.

Practice set (kit): score 707,410 (baseline fixed-paeth: 420,399),
all 8 instances exact, runtime ~18 s for the set (limit 60 s),
deterministic (two runs produce byte-identical outputs).

## License

MIT. See LICENSE.
