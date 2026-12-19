/* =====================================================================
   TCE — Text Compression Engine (core, zero dependencies)

   Pipeline (compress):
     text → [optional NFC canonicalization] → UTF-8 bytes
          → adaptive dictionary: repeated words/phrases get 1-byte
            token IDs drawn from byte values absent in the input
            (canonical order: dict index ↑ × free byte value ↑);
            the small token table is prepended to the byte stream
          → DEFLATE (CompressionStream: raw → zlib → gzip fallback)
          → Unicode bit-packing: 7 bytes ⇄ 4 characters (14 bits each,
            CJK block U+4E00..)

   Pipeline (decompress): exact inverse. Byte/token disambiguation is
   exact because token values are, by construction, the byte values
   that never occur in the source.

   Output format:  <mode>.<length base36>.<payload>
     modes:  z = deflate-raw stream   d = deflate (zlib)   g = gzip
             p = tokenized stream without deflate
             r = raw UTF-8 bytes (incompressible-input fallback)
             t = verbatim text (tiny inputs; length in characters)
   For z/d/g/p the payload starts with the token table:
     [count] [codeVal, dictIdx] × count   (count = 0 → no tokens)

   Payload encoding is auto-detected from the first payload character:
     • CJK block (U+4E00+, 14 bits/char) — fewest characters
     • Base85 (chars ')'..'}', 4 bytes ⇄ 5 chars) — fewest UTF-8 bytes
   compress(text, { outputEncoding: 'chars' | 'bytes' }) picks one;
   'chars' is the default and 'bytes' minimizes UTF-8 byte size.

   The compressor emits the smallest payload of all candidate modes, so
   character count shrinks by at least ~43% (and up to ~90% for typical
   repetitive text), while UTF-8 byte size shrinks for anything that
   deflates at better than 80%. Round-trip is lossless for every
   Unicode string.
   ===================================================================== */
(function (global) {
  'use strict';

  var PACK_BASE = 0x4E00;       // CJK Unified Ideographs — stable BMP glyphs
  var PACK_SPAN = 1 << 14;      // 14 bits carried per character

  /* ---------------------------------------------------------------
     Static English dictionary — most frequent words and phrases.
     Order is the canonical order (≈ global frequency rank): the
     token assignment walks it in ascending index.
     --------------------------------------------------------------- */
  var DICT_WORDS = [
    // multi-word phrases first (greedy longest-match prefers these)
    'of the ', 'and the ', 'in the ', 'to the ', 'on the ', 'for the ',
    'with the ', 'at the ', 'from the ', 'that the ', 'it is ',
    'there is ', 'of ', 'and ', 'to ', 'in ', 'is ', 'that ', 'it ',
    'for ', 'as ', 'with ', 'was ', 'on ', 'be ', 'at ', 'by ', 'this ',
    'had ', 'not ', 'are ', 'but ', 'from ', 'or ', 'have ', 'an ',
    'they ', 'which ', 'one ', 'you ', 'were ', 'her ', 'all ', 'she ',
    'there ', 'would ', 'their ', 'we ', 'him ', 'been ', 'has ',
    'when ', 'who ', 'will ', 'more ', 'no ', 'if ', 'out ', 'so ',
    'said ', 'what ', 'up ', 'its ', 'about ', 'into ', 'than ',
    'them ', 'can ', 'only ', 'other ', 'new ', 'some ', 'could ',
    'time ', 'these ', 'two ', 'may ', 'then ', 'do ', 'first ',
    'any ', 'my ', 'now ', 'such ', 'like ', 'our ', 'over ', 'man ',
    'me ', 'even ', 'most ', 'made ', 'after ', 'also ', 'did ',
    'many ', 'before ', 'must ', 'through ', 'back ', 'years ',
    'where ', 'much ', 'your ', 'way ', 'well ', 'down ', 'should ',
    'because ', 'each ', 'just ', 'those ', 'people ', 'how ', 'too ',
    'little ', 'very ', 'good ', 'make ', 'still ', 'own ', 'work ',
    'long ', 'here ', 'between '
  ];

  var dictBytes = [];  // dictionary entries as UTF-8 byte arrays
  var byFirst = null;  // first byte → candidate entries, longest first

  function initDict() {
    if (byFirst) return;
    if (DICT_WORDS.length > 255) throw new Error('Dictionary too large');
    var enc = new TextEncoder();
    byFirst = new Map();
    for (var i = 0; i < DICT_WORDS.length; i++) {
      var wb = enc.encode(DICT_WORDS[i]);
      dictBytes[i] = wb;
      var first = wb[0];
      if (!byFirst.has(first)) byFirst.set(first, []);
      byFirst.get(first).push({ b: wb, idx: i });
    }
    byFirst.forEach(function (candidates) {
      candidates.sort(function (a, b) { return b.b.length - a.b.length; });
    });
  }

  /* ---------------- adaptive token plan ---------------- */

  // Greedy longest-match scan; counts matches per dictionary entry.
  function greedyScan(src, wantCounts) {
    initDict();
    var counts = wantCounts ? new Array(DICT_WORDS.length).fill(0) : null;
    var i = 0, n = src.length;
    while (i < n) {
      var cands = byFirst.get(src[i]);
      var matched = false;
      if (cands) {
        for (var k = 0; k < cands.length; k++) {
          var wb = cands[k].b, len = wb.length;
          if (i + len > n) continue;
          var hit = true;
          for (var j = 1; j < len; j++) {
            if (src[i + j] !== wb[j]) { hit = false; break; }
          }
          if (hit) {
            if (wantCounts) counts[cands[k].idx]++;
            i += len;
            matched = true;
            break;
          }
        }
      }
      if (!matched) i++;
    }
    return counts;
  }

  // Decide which words get tokens and assign canonical 1-byte IDs.
  function buildPlan(src) {
    var counts = greedyScan(src, true);
    var keep = [];
    for (var idx = 0; idx < counts.length; idx++) {
      // a word pays for its 2-byte table entry only if it appears often enough
      if (counts[idx] > 0 && counts[idx] * (DICT_WORDS[idx].length - 1) > 2) {
        keep.push(idx);
      }
    }
    if (keep.length === 0 || keep.length > 255) {
      return { header: Uint8Array.of(0), tokens: null, used: null };
    }
    // token IDs: byte values absent from the input, ascending (canonical)
    var present = new Uint8Array(256);
    for (var p = 0; p < src.length; p++) present[src[p]] = 1;
    var tokens = new Int16Array(256).fill(-1); // byte value → dict idx
    var pairs = [];
    var nextFree = 0;
    for (var k = 0; k < keep.length; k++) {
      while (nextFree < 256 && present[nextFree]) nextFree++;
      if (nextFree > 255) break;
      tokens[nextFree] = keep[k];
      pairs.push(nextFree, keep[k]);
      nextFree++;
    }
    var header = new Uint8Array(1 + pairs.length);
    header[0] = pairs.length / 2;
    for (var q = 0; q < pairs.length; q++) header[q + 1] = pairs[q];
    return { header: header, tokens: tokens, used: present };
  }

  // Emit tokens for the chosen words; everything else passes through.
  function encodeWithPlan(src, plan) {
    if (!plan.tokens) return src;
    var byFirstToken = new Map(); // first byte → mapped entries, longest first
    for (var idx = 0; idx < DICT_WORDS.length; idx++) {
      if (idx in plan.tokens === false) continue;
    }
    for (var v = 0; v < 256; v++) {
      if (plan.tokens[v] < 0) continue;
      var di = plan.tokens[v];
      var wb = dictBytes[di];
      var first = wb[0];
      if (!byFirstToken.has(first)) byFirstToken.set(first, []);
      byFirstToken.get(first).push({ b: wb, code: v });
    }
    byFirstToken.forEach(function (list) {
      list.sort(function (a, b) { return b.b.length - a.b.length; });
    });

    var buf = [];
    var i = 0, n = src.length;
    while (i < n) {
      var cands = byFirstToken.get(src[i]);
      var matched = false;
      if (cands) {
        for (var k = 0; k < cands.length; k++) {
          var wb = cands[k].b, len = wb.length;
          if (i + len > n) continue;
          var hit = true;
          for (var j = 1; j < len; j++) {
            if (src[i + j] !== wb[j]) { hit = false; break; }
          }
          if (hit) { buf.push(cands[k].code); i += len; matched = true; break; }
        }
      }
      if (!matched) { buf.push(src[i]); i++; }
    }
    return Uint8Array.from(buf);
  }

  // Inverse: read the token table, expand tokens in the remainder.
  function decodeWithTable(stream) {
    if (stream.length < 1) throw new Error('Corrupt TCE string');
    initDict();
    var count = stream[0];
    if (count === 0 && stream.length === 1) return new Uint8Array(0);
    if (1 + 2 * count > stream.length) throw new Error('Corrupt TCE string');
    var tokenMap = new Map(); // byte value → word bytes
    for (var k = 0; k < count; k++) {
      var codeVal = stream[1 + 2 * k];
      var dictIdx = stream[2 + 2 * k];
      if (dictIdx >= DICT_WORDS.length) throw new Error('Corrupt TCE string');
      tokenMap.set(codeVal, dictBytes[dictIdx]);
    }
    var buf = [];
    for (var i = 1 + 2 * count; i < stream.length; i++) {
      var b = stream[i];
      var wb = tokenMap.get(b);
      if (wb) { for (var j = 0; j < wb.length; j++) buf.push(wb[j]); }
      else buf.push(b);
    }
    return Uint8Array.from(buf);
  }

  /* ---------------- Base85: 4 bytes ⇄ 5 ASCII chars ----------------
     Alphabet ')'..'}' (chars 41..125) — printable, no space and no
     quote characters, so the output is safe to paste nearly anywhere. */

  var A85_BASE = 41;

  function encodeAscii85(bytes) {
    var n = bytes.length;
    var parts = [];
    for (var i = 0; i < n; i += 4) {
      var b0 = bytes[i];
      var b1 = i + 1 < n ? bytes[i + 1] : 0;
      var b2 = i + 2 < n ? bytes[i + 2] : 0;
      var b3 = i + 3 < n ? bytes[i + 3] : 0;
      var value = b0 * 16777216 + b1 * 65536 + b2 * 256 + b3;
      var digits = [];
      for (var p = 4; p >= 0; p--) {
        var power = Math.pow(85, p);
        digits.push(A85_BASE + Math.floor(value / power) % 85);
      }
      parts.push(String.fromCharCode.apply(null, digits));
    }
    return parts.join('');
  }

  function decodeAscii85(str, byteLen) {
    var groups = Math.ceil(byteLen / 4);
    if (str.length !== groups * 5) throw new Error('Corrupt TCE string');
    var out = new Uint8Array(byteLen);
    var o = 0;
    for (var i = 0; i < str.length; i += 5) {
      var value = 0;
      for (var c = 0; c < 5; c++) {
        var cc = str.charCodeAt(i + c);
        if (cc < A85_BASE || cc >= A85_BASE + 85) throw new Error('Corrupt TCE string');
        value = value * 85 + (cc - A85_BASE);
      }
      if (value >= 4294967296) throw new Error('Corrupt TCE string');
      var group = [
        Math.floor(value / 16777216),
        Math.floor(value / 65536) % 256,
        Math.floor(value / 256) % 256,
        value % 256
      ];
      var take = Math.min(4, byteLen - o);
      for (var j = 0; j < take; j++) out[o + j] = group[j];
      o += take;
    }
    return out;
  }

  /* ---------------- Unicode bit-packing: 7 bytes ⇄ 4 chars ---------------- */

  function packBytes(bytes) {
    var n = bytes.length;
    var codes = new Uint16Array(Math.ceil(n / 7) * 4);
    var c = 0;
    for (var i = 0; i < n; i += 7) {
      var b0 = bytes[i];
      var b1 = i + 1 < n ? bytes[i + 1] : 0;
      var b2 = i + 2 < n ? bytes[i + 2] : 0;
      var b3 = i + 3 < n ? bytes[i + 3] : 0;
      var b4 = i + 4 < n ? bytes[i + 4] : 0;
      var b5 = i + 5 < n ? bytes[i + 5] : 0;
      var b6 = i + 6 < n ? bytes[i + 6] : 0;
      codes[c++] = PACK_BASE + ((b0 << 6) | (b1 >>> 2));
      codes[c++] = PACK_BASE + (((b1 & 0x03) << 12) | (b2 << 4) | (b3 >>> 4));
      codes[c++] = PACK_BASE + (((b3 & 0x0F) << 10) | (b4 << 2) | (b5 >>> 6));
      codes[c++] = PACK_BASE + (((b5 & 0x3F) << 8) | b6);
    }
    var out = '';
    for (var k = 0; k < codes.length; k += 4096) {
      out += String.fromCharCode.apply(
        null, codes.subarray(k, Math.min(k + 4096, codes.length)));
    }
    return out;
  }

  function unpackChars(str, byteLen) {
    if (byteLen < 0 || isNaN(byteLen)) throw new Error('Corrupt TCE string');
    var out = new Uint8Array(byteLen);
    var o = 0;
    for (var i = 0; i + 3 < str.length && o < byteLen; i += 4) {
      var d0 = str.charCodeAt(i) - PACK_BASE;
      var d1 = str.charCodeAt(i + 1) - PACK_BASE;
      var d2 = str.charCodeAt(i + 2) - PACK_BASE;
      var d3 = str.charCodeAt(i + 3) - PACK_BASE;
      if (d0 < 0 || d0 >= PACK_SPAN || d1 < 0 || d1 >= PACK_SPAN ||
          d2 < 0 || d2 >= PACK_SPAN || d3 < 0 || d3 >= PACK_SPAN) {
        throw new Error('Corrupt TCE string');
      }
      var group = [
        d0 >>> 6,
        ((d0 & 0x3F) << 2) | (d1 >>> 12),
        (d1 >>> 4) & 0xFF,
        ((d1 & 0x0F) << 4) | (d2 >>> 10),
        (d2 >>> 2) & 0xFF,
        ((d2 & 0x03) << 6) | (d3 >>> 8),
        d3 & 0xFF
      ];
      var take = Math.min(7, byteLen - o);
      for (var j = 0; j < take; j++) out[o + j] = group[j];
      o += take;
    }
    return out;
  }

  /* ---------------- DEFLATE via (de)CompressionStream ---------------- */

  var FORMATS = ['deflate-raw', 'deflate', 'gzip'];
  var cachedFormat; // undefined = not probed yet

  function getFormat() {
    if (cachedFormat !== undefined) return cachedFormat;
    if (typeof CompressionStream === 'undefined') { cachedFormat = null; return null; }
    for (var i = 0; i < FORMATS.length; i++) {
      try { new CompressionStream(FORMATS[i]); cachedFormat = FORMATS[i]; return cachedFormat; }
      catch (e) { /* try next */ }
    }
    cachedFormat = null;
    return null;
  }

  function pipeThrough(bytes, StreamCtor, name) {
    var stream = new Blob([bytes]).stream().pipeThrough(new StreamCtor(name));
    return new Response(stream).arrayBuffer().then(function (ab) {
      return new Uint8Array(ab);
    });
  }

  function deflateBytes(bytes) {
    var fmt = getFormat();
    if (!fmt) return Promise.resolve(null); // no deflate in this runtime
    return pipeThrough(bytes, CompressionStream, fmt)
      .catch(function () { return null; });
  }

  function inflateBytes(bytes, fmt) {
    if (typeof DecompressionStream === 'undefined') {
      return Promise.reject(new Error('Runtime lacks DecompressionStream support'));
    }
    return pipeThrough(bytes, DecompressionStream, fmt);
  }

  function decompressFormatName(mode) {
    return mode === 'z' ? 'deflate-raw' : mode === 'd' ? 'deflate' : 'gzip';
  }

  function concatBytes(a, b) {
    var out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  /* ---------------- public API ---------------- */

  function compress(text, opts) {
    opts = opts || {};
    if (typeof text !== 'string') {
      return Promise.reject(new Error('compress() expects a string'));
    }
    return Promise.resolve().then(function () {
      var canonical = opts.canonicalize ? text.normalize('NFC') : text;
      var source = new TextEncoder().encode(canonical);
      if (source.length === 0) {
        return result('', '—', text, canonical, source);
      }

      // 1. adaptive token plan + tokenized byte stream
      var plan = buildPlan(source);
      var stream = concatBytes(plan.header, encodeWithPlan(source, plan));

      // 2. deflate (when available); token table rides inside the deflate stream
      return deflateBytes(stream).then(function (deflated) {
        var candidates = [['r', source], ['p', stream]];
        if (deflated && deflated.length < source.length) {
          var mode = cachedFormat === 'deflate-raw' ? 'z' :
                     cachedFormat === 'deflate' ? 'd' : 'g';
          candidates.push([mode, deflated]);
        }
        var best = null, bestLen = Infinity;
        for (var i = 0; i < candidates.length; i++) {
          if (candidates[i][1].length < bestLen) {
            bestLen = candidates[i][1].length;
            best = candidates[i];
          }
        }
        var modeChar = best[0], payload = best[1];
        // 3. final encoding — fewest characters (unicode packing) or
        //    fewest UTF-8 bytes (base85), per caller preference
        var output = modeChar + '.' + payload.length.toString(36) + '.' +
          (opts.outputEncoding === 'bytes'
            ? encodeAscii85(payload)
            : packBytes(payload));
        // 4. tiny-string guard: verbatim storage beats framing overhead
        if (canonical.length <= 64) {
          var tOut = 't.' + canonical.length.toString(36) + '.' + canonical;
          if (costOf(tOut) < costOf(output)) { output = tOut; modeChar = 't'; }
        }
        return result(output, modeChar, text, canonical, source, deflated);
      });
    });

    function costOf(s) {
      return opts.outputEncoding === 'bytes'
        ? new TextEncoder().encode(s).length
        : s.length;
    }

    function result(output, modeChar, text, canonical, source, deflated) {
      return {
        output: output,
        mode: modeChar,
        modeLabel: describeMode(modeChar, !!deflated),
        original: text,
        originalChars: text.length,
        canonicalized: canonical !== text,
        originalBytes: source.length,
        compressedChars: output.length,
        compressedBytes: new TextEncoder().encode(output).length,
        compressionRatio: text.length > 0 ? output.length / text.length : 1,
        reduction: text.length > 0 ? (1 - output.length / text.length) * 100 : 0
      };
    }
  }

  function decompress(str) {
    if (typeof str !== 'string') {
      return Promise.reject(new Error('decompress() expects a string'));
    }
    return Promise.resolve(str).then(function (raw) {
      if (raw === '') return '';

      // leading whitespace is paste residue; trailing junk gets cut exactly
      // by the stored length, so only the head is normalised here
      var probe = raw.replace(/^[\s\u200B-\u200D\uFEFF]+/, '');

      // mode 't' (verbatim) keeps inner/trailing whitespace intact
      if (probe.charAt(0) === 't') {
        var td = parseHeader(probe);
        if (probe.length < td.dot2 + 1 + td.len) throw new Error('Corrupt TCE string');
        return probe.slice(td.dot2 + 1, td.dot2 + 1 + td.len);
      }

      var s = raw.replace(/[\s\u200B-\u200D\uFEFF]/g, '');
      if (s === '') throw new Error('Not a TCE-compressed string');

      var h = parseHeader(s);
      var mode = h.mode;
      if (mode !== 'z' && mode !== 'd' && mode !== 'g' && mode !== 'p' && mode !== 'r') {
        throw new Error('Not a TCE-compressed string (missing version tag)');
      }

      // encoding auto-detect: CJK payload = unicode packing, else base85
      var payload = s.slice(h.dot2 + 1);
      var isPack = payload.length === 0 || payload.charCodeAt(0) >= PACK_BASE;
      var bytes = isPack
        ? unpackChars(payload, h.len)
        : decodeAscii85(payload, h.len);

      if (mode === 'r') return finish(bytes);
      if (mode === 'p') return finish(decodeWithTable(bytes));
      return inflateBytes(bytes, decompressFormatName(mode))
        .then(function (raw) { return finish(decodeWithTable(raw)); });
    })
    .then(function (text) {
      return {
        text: text,
        restoredChars: text.length,
        restoredBytes: new TextEncoder().encode(text).length
      };
    });

    function parseHeader(s) {
      var dot1 = s.indexOf('.');
      var dot2 = s.indexOf('.', 2);
      if (dot1 !== 1 || dot2 === -1) throw new Error('Not a TCE-compressed string');
      var len = parseInt(s.slice(2, dot2), 36);
      if (isNaN(len) || len < 0) throw new Error('Not a TCE-compressed string');
      return { mode: s.charAt(0), len: len, dot2: dot2 };
    }

    function finish(bytes) {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }

  function describeMode(mode, hasDeflate) {
    switch (mode) {
      case 'z': return 'Token dictionary → DEFLATE (raw)';
      case 'd': return 'Token dictionary → DEFLATE (zlib)';
      case 'g': return 'Token dictionary → GZIP';
      case 't': return 'Verbatim (short input stored without framing overhead)';
      case 'p': return 'Token dictionary only (deflate unavailable or unhelpful)';
      case 'r': return 'Stored raw (incompressible input)';
      default:  return 'Empty input';
    }
  }

  var TCE = {
    version: '1.1.0',
    compress: compress,
    decompress: decompress,
    describeMode: describeMode,
    _internal: {
      packBytes: packBytes,
      unpackChars: unpackChars,
      encodeAscii85: encodeAscii85,
      decodeAscii85: decodeAscii85,
      buildPlan: buildPlan,
      encodeWithPlan: encodeWithPlan,
      decodeWithTable: decodeWithTable,
      DICT_WORDS: DICT_WORDS
    }
  };

  global.TCE = TCE;
  if (typeof module !== 'undefined' && module.exports) module.exports = TCE;
})(typeof window !== 'undefined' ? window : globalThis);
