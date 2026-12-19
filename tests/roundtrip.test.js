/* Round-trip + stats test. Run: node tests/roundtrip.test.js */
'use strict';
const TCE = require('../engine.js');

const PROSE = `Compression is the art of saying more with less. In the early days of computing, every byte was precious: memory was expensive, storage was tiny, and networks were slow. Programmers learned to think in terms of bits and bytes, and whole algorithms were invented just to squeeze a few more characters into a fixed block of memory. Today storage is cheap, but the problem has not gone away. The web moves trillions of messages a day across networks that cost real money, and every megabyte saved is a megabyte that does not have to travel, be cached, or be stored.

Text compression works because natural language is wildly redundant. The letter 'e' appears far more often than the letter 'z'. The word 'the' is so common in English that it makes up about seven percent of everything we write. Words repeat, phrases repeat, sentences echo one another. A good compression engine finds that redundancy and replaces it with shorter descriptions: instead of writing the same long word over and over, it writes a code that says 'use that thing we saw before'.

The engine in this project layers three techniques. First, a static dictionary turns the most frequent English words and phrases into single bytes. Second, the DEFLATE algorithm finds repeated patterns and encodes frequent bytes with fewer bits. Third, the byte stream is packed into Unicode characters so that the final string is short enough to paste anywhere. Put together, these layers routinely shorten ordinary text by seventy to eighty percent, and the original can always be restored with no loss at all.`;

const JSON_SAMPLE = JSON.stringify({
  app: { name: 'text-compression-engine', version: '1.0.0', license: 'MIT' },
  settings: { theme: 'dark', autosave: true, autosaveInterval: 30, autosaveUnit: 'seconds' },
  users: [
    { id: 1, name: 'Alice Johnson', email: 'alice@example.com', role: 'admin', active: true },
    { id: 2, name: 'Bob Smith', email: 'bob@example.com', role: 'editor', active: true },
    { id: 3, name: 'Carol White', email: 'carol@example.com', role: 'viewer', active: false }
  ],
  logs: [
    'GET /api/users 200 12ms', 'GET /api/users 200 11ms', 'GET /api/users 200 13ms',
    'POST /api/users 201 45ms', 'GET /api/users 200 10ms', 'PUT /api/users/2 200 32ms',
    'GET /api/users 200 12ms', 'DELETE /api/users/3 204 28ms'
  ]
}, null, 2);

const LOG_SAMPLE = ('INFO  worker heartbeat ok latency=12ms target=/api/v1/items\n' +
  'DEBUG cache hit key=user:42:profile bytes=1024\n').repeat(30) +
  'WARN slow query duration=850ms query="SELECT * FROM items"\n';

const RANDOM_ASCII = Array.from({ length: 2000 },
  () => String.fromCharCode(33 + Math.floor(Math.random() * 94))).join('');

const UNICODE = '你好，世界！これはテストです。🎉 Emojis, 中文, ελληνικά, हिन्दी — ' +
  'mixed scripts are fine 😀😀😀. ' + 'naïve café résumé '.repeat(20);

const CONTROL = 'null\u0000 and DEL\u007F chars are escaped correctly\u0000\u007F';

const samples = [
  ['empty', ''],
  ['single char', 'a'],
  ['short', 'Hello, World!'],
  ['repeated short', 'abcabcabcabcabcabcabcabcabcabc'],
  ['prose', PROSE],
  ['JSON with logs', JSON_SAMPLE],
  ['repetitive log', LOG_SAMPLE],
  ['random ASCII (incompressible)', RANDOM_ASCII],
  ['unicode + emoji', UNICODE],
  ['control chars', CONTROL],
  ['long random stress', (RANDOM_ASCII + '|' + PROSE).repeat(40)]
];

(async () => {
  let passed = 0, failed = 0;
  const rows = [];
  for (const [name, text] of samples) {
    for (const opts of [{}, { outputEncoding: 'bytes' }, { canonicalize: true }]) {
      try {
        const c = await TCE.compress(text, opts);
        const d = await TCE.decompress(c.output);
        if (d.text !== text) {
          failed++;
          console.log(`✗ ${name} [${JSON.stringify(opts)}]: MISMATCH (got ${d.text.length} chars)`);
          continue;
        }
        passed++;
        if (JSON.stringify(opts) === '{}') {
          rows.push([name, text.length, c.originalBytes,
            c.output.length, c.compressedBytes, c.reduction, c.mode, c.modeLabel]);
        }
      } catch (err) {
        failed++;
        console.log(`✗ ${name} [${JSON.stringify(opts)}]: ERROR ${err.message}`);
      }
    }
  }

  console.log('\nRound-trip integrity (3 option sets × ' + samples.length + ' samples):');
  console.log(`  ${passed} passed, ${failed} failed`);

  console.log('\nCompression results (default options, unicode packing):');
  console.log('  sample                              chars bytes |  chars  utf8   red.  mode');
  for (const [name, chars, bytes, oChars, oBytes, red, mode, label] of rows) {
    console.log(
      `  ${name.padEnd(32)} ${String(chars).padStart(6)} ${String(bytes).padStart(5)} |` +
      ` ${String(oChars).padStart(6)} ${String(oBytes).padStart(5)}  ` +
      `${red.toFixed(1).padStart(6)}%  ${mode} (${label})`);
  }

  // pack/unpack fuzz across every length 0..200
  const P = TCE._internal;
  for (let n = 0; n <= 200; n++) {
    const bytes = new Uint8Array(n);
    for (let i = 0; i < n; i++) bytes[i] = (i * 31 + 7) & 0xFF;
    const packed = P.packBytes(bytes);
    const back = P.unpackChars(packed, n);
    if (back.length !== n || bytes.some((b, i) => back[i] !== b)) {
      console.log(`✗ pack/unpack failed at length ${n}`);
      failed++;
    }
  }
  if (failed === 0) console.log(`\nAll pack/unpack lengths (0..200) round-trip correctly ✓`);
  process.exit(failed === 0 ? 0 : 1);
})();
