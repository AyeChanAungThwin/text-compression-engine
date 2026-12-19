# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

A static, dependency-free web project: a lossless text compression engine (compress and later restore the exact original string) with a browser UI. No build step — files run directly.

## Commands

```bash
node tests/roundtrip.test.js   # run the full integrity + benchmark suite
node --check engine.js         # syntax-check a script
python3 -m http.server 8080    # serve the UI (or just open index.html)
```

Tests are plain Node scripts with no test framework — a single test is just a `node -e "..."` snippet against `require('./engine.js')`. Test output goes to stdout; the process exits non-zero on any failure.

## Architecture

**`engine.js` is the whole engine** and is deliberately standalone: no DOM access, works in both browser (`window.TCE`) and Node (`module.exports`) via the `typeof module` check at the bottom. `app.js` (UI wiring) and `tests/roundtrip.test.js` both consume only the public `TCE.compress`/`TCE.decompress`; internals live under `TCE._internal` for tests.

The pipeline (compress): text → [optional NFC canonicalization] → UTF-8 bytes → adaptive token dictionary → DEFLATE (`CompressionStream`, async) → final packing. Decompression is the exact inverse. Key invariants to preserve when editing:

0. **NFC canonicalization is compress-side only** (`opts.canonicalize`, off by default in the engine; the UI checkbox `#canonicalize` is checked by default on both pages). `decompress` performs no normalization and returns the canonicalized form, so a non-NFC input with the option on round-trips to its NFC equivalent, not the original — reflected in `res.canonicalized` and the "· NFC-canonicalized" mode label in `app.js`.

1. **Token IDs must be byte values absent from the input.** `buildPlan()` draws 1-byte token codes from the complement of the input's byte set and assigns them in canonical order (dict index ascending × free byte value ascending), recording `[codeVal, dictIdx]` pairs in a header prepended to the stream. This is what makes decode unambiguous with zero escaping: a decode-side "is this byte a token or a literal?" question is exact. Any change here must keep that invariant.
2. **Mode selection always picks the smallest payload** among `r` (raw source), `p` (tokens only), and `z`/`d`/`g` (deflate variants, chosen by runtime support probed with the cache in `getFormat()`), then applies the final encoding.
3. **Output format is `<mode>.<length base36>.<payload>`** with modes `z`/`d`/`g`/`p`/`r` plus `t` (verbatim, tiny inputs). The payload encoding (Unicode packing: 7 bytes ⇄ 4 CJK chars, fewest *characters*; or Base85 `)`–`}`, 4 ⇄ 5 ASCII chars, fewest *UTF-8 bytes*) is **auto-detected on decompress from the first payload char** (`charCodeAt >= 0x4E00` → packing), so it deliberately is not in the header — do not add an encoding flag to the header without keeping back-compat with existing compressed strings.
4. **Whitespace handling differs by mode in `decompress`**: non-`t` modes have all whitespace stripped (payload never contains whitespace); `t` mode keeps the string verbatim and relies on the stored length to cut pasted trailing junk. Leading whitespace is paste residue and is stripped for all modes.
5. **Padding discipline:** the packing functions pad partial 7-byte (or 4-byte, Base85) groups with zeros and rely entirely on the header length to trim; `unpackChars`/`decodeAscii85` validate each character and throw `Corrupt TCE string` on out-of-range values.

`demo.html` is the artifact-ready twin of `index.html` (content-only body: no DOCTYPE/html/head/body tags, metas `claude:search` and `claude:viewport-fit-sides` at top). Both reference the same `engine.js`/`app.js`/`style.css`; UI element IDs are shared, so an ID change must hit both files.

`style.css` is dark-first: dark tokens on bare `:root` (with `color-scheme: dark`), light tokens under both `@media (prefers-color-scheme: light) { :root:not([data-theme="dark"]) }` and `:root[data-theme="light"]`. Components style through tokens only, never literals inside theme blocks. The single side gutter lives on `body` using `max(16px, env(safe-area-inset-*))`.

## Honest-limitation stance

No lossless scheme can shorten every string by 80% (pigeonhole), and the project leans into that: the UI always reports the measured reduction for the actual input and auto-verifies the round trip. Keep claims in copy/UI measured, not aspirational.
