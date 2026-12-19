# Text Compression Engine (TCE)

A static, dependency-free web project that **compresses any string, losslessly, in the browser** — and restores the exact original from the shortened string.

- **Character count** of the output: typically **50–97% shorter** for ordinary text (up to ~90%+ for repetitive text), never more than a few characters longer than the input (tiny inputs are stored verbatim).
- **UTF-8 byte size**: shrinks whenever the input deflates well; an optional *byte-optimized* mode (Base85) minimizes byte size when the payload is stored or sent as bytes.
- **Always lossless** — the page automatically round-trips every compression and shows a verification badge.

## Run it

No build step. Either open `index.html` directly in a browser, or serve the folder:

```bash
python3 -m http.server 8080
# → http://localhost:8080
```

## How it works

```
text ──► [optional NFC canonicalization] ──► UTF-8 bytes
     ──► adaptive token dictionary            (repeated words/phrases → 1-byte IDs
                                               drawn from byte values absent in the
                                               input, assigned in canonical order;
                                               the tiny token table rides in-stream)
     ──► DEFLATE                              (CompressionStream; raw → zlib → gzip
                                               depending on runtime support)
     ──► final packing                        (Unicode: 7 bytes ⇄ 4 chars, fewest
                                               characters · or Base85: 4 ⇄ 5 chars,
                                               fewest UTF-8 bytes)
```

**Why it is unambiguous:** token IDs are byte values that never occur in the original input, so decoder-side "is this byte a token or a literal?" is exact — no escaping is ever needed.

**Output format:** `<mode>.<length, base36>.<payload>`

| mode | pipeline |
|------|----------|
| `z` | token dictionary → deflate-raw |
| `d` | token dictionary → deflate (zlib) |
| `g` | token dictionary → gzip |
| `p` | token dictionary only (deflate unavailable or unhelpful) |
| `r` | raw UTF-8 bytes (incompressible input) |
| `t` | verbatim text (tiny inputs, avoids framing overhead) |

The payload encoding (Unicode-packed vs Base85) is auto-detected from the first payload character, so old strings keep decompressing no matter which mode you used.

## API

```html
<script src="engine.js"></script>
<script>
  TCE.compress('Hello, World!').then(res => console.log(res.output, res.reduction));
  TCE.decompress('…').then(res => console.log(res.text));
</script>
```

- `TCE.compress(text, opts)` → `{ output, mode, modeLabel, originalChars, originalBytes, compressedChars, compressedBytes, reduction, canonicalized }`
  - `opts.outputEncoding`: `'chars'` (default — fewest characters) or `'bytes'` (fewest UTF-8 bytes)
  - `opts.canonicalize`: apply Unicode NFC normalization (equivalent strings → same output)
- `TCE.decompress(string)` → `{ text, restoredChars, restoredBytes }`

## Honest limits

No lossless algorithm can shorten *every* string by 80% (there are strictly fewer short strings than long ones — pigeonhole principle). What this engine guarantees instead:

1. Every string round-trips **byte-for-byte**.
2. Typical compressible text shrinks 50–97% in characters.
3. The tool always shows and verifies the *actual* result for *your* input.

## Tests

```bash
node tests/roundtrip.test.js
```

Covers 11 sample types × 3 option sets (round-trip integrity), plus a pack/unpack fuzz across byte lengths 0–200.

## Files

| file | role |
|------|------|
| `index.html` | page structure |
| `style.css` | UI design (auto light/dark) |
| `app.js` | UI wiring |
| `engine.js` | the compression engine (shared by UI and Node tests) |
| `tests/roundtrip.test.js` | integrity + benchmark suite |
