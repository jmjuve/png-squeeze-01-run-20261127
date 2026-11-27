# Squeeze screenshots into the smallest PNG — 27 November 2026

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/jmjuve/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/jmjuve/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A program that rewrites each 1280×720 RGBA screenshot as a lossless PNG in as
few bytes as it can, for the [make.fun png-squeeze-01-run-20261127 bounty](https://make.fun/bounty/png-squeeze-01-run-20261127).

## How it works

- **Colour forms** — palette (by count and by luminance) for ≤256-colour
  images, grey, grey+alpha, RGB, RGBA, and grey/RGB with a single-colour
  tRNS key for transparent captures.
- **Filter screen** — every row's five PNG filters, minimum-sum and
  fewest-pairs per-row choices, plus brute-force-by-zlib-cost for grey
  forms, weighed by zlib level 6 plus PLTE/tRNS chunk cost.
- **Custom deflate** — lazy longest-match LZ77 (hash chains of 4096,
  word-at-a-time match extension, end-byte pruning) with per-block optimal
  Huffman codes, alongside several Node zlib settings; the smallest stream
  wins.

## Practice set

Score **714,150** on the kit practice set (8/8 answered, all exact, passed),
in ~28 s wall for the whole set (budget 60 s); two runs byte-identical.
The house baseline fixed-paeth 1.0.0 scores ~420,000 on the same set.

Run: `MAKEFUN_INPUT_DIR=<input> MAKEFUN_OUTPUT_DIR=<output> node main.ts`
