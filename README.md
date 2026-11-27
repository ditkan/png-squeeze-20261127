# PNG Squeeze — entry v2

[![Competition](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/ditkan/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/ditkan/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG recompressor for the make.fun **png-squeeze-01-run-20261127** bounty.
It reads every instance under `MAKEFUN_INPUT_DIR` (default `/input`) and writes a
pixel-identical, smaller PNG to the matching folder under `MAKEFUN_OUTPUT_DIR`
(default `/output`). Node.js standard library only; fully deterministic — the work
budget never depends on the clock.

## How it squeezes

1. **Colour-form search.** Each image is re-expressed in every PNG colour form that
   can hold it losslessly: palette (three index orders, optional `tRNS`), greyscale,
   greyscale + `tRNS`, greyscale + alpha, RGB, RGB + `tRNS` (single transparent
   colour), and RGBA.
2. **Filter search.** Every form is filtered with the fixed filters (None, Sub, Up,
   Average, Paeth — wide multi-byte forms skip Sub and Average, which never come
   close on such pixels) plus two adaptive per-row strategies — minimum absolute
   sum, a left/up predictor blend chosen per row — and a brute-force strategy that
   weighs each row's five filters by actually deflating the row against the recent
   output. Filter 0 (None) is a first-class candidate: on smooth alpha imagery it
   beats every predictive filter, because filtering destroys byte-level repetition.
3. **Screening.** Candidates are ranked by a level-6 zlib pass; the plain stream of
   the best candidate is kept as a fallback.
4. **Cost-optimal deflate.** The best candidate — and the runner-up when its screen
   size is within 3% — is recompressed with a from-scratch optimal-parse deflate:
   hash-chain match finding with two candidates per position, code lengths from
   package-merge, an exact shortest-path parse under those lengths (iterated), and
   a one- vs two-block choice made by exact bit accounting. Whichever stream is
   smallest wins.

## Running

```sh
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node main.ts
```

## License

MIT — see `LICENSE`.
