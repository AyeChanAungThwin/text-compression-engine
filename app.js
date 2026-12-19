/* Text Compression Engine — UI wiring */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };

  var els = {
    input: $('input'),
    inputCount: $('input-count'),
    btnCompress: $('btn-compress'),
    compressError: $('compress-error'),
    result: $('result'),
    statOriginal: $('stat-original'),
    statCompressed: $('stat-compressed'),
    statReduction: $('stat-reduction'),
    statBytes: $('stat-bytes'),
    statMode: $('stat-mode'),
    barFill: $('bar-fill'),
    output: $('output'),
    btnCopy: $('btn-copy'),
    btnToDecomp: $('btn-to-decomp'),
    verifyBadge: $('verify-badge'),
    canonicalize: $('canonicalize'),

    compressedIn: $('compressed-in'),
    compressedCount: $('compressed-count'),
    btnDecompress: $('btn-decompress'),
    btnFromComp: $('btn-from-comp'),
    decompressError: $('decompress-error'),
    restored: $('restored'),
    statRestored: $('stat-restored'),
    statIntegrity: $('stat-integrity'),
    restoredOutput: $('restored-output'),
    btnCopy2: $('btn-copy-2')
  };

  var SAMPLES = {
    prose: 'Compression is the art of saying more with less. In the early days of computing, every byte was precious: memory was expensive, storage was tiny, and networks were slow. Programmers learned to think in terms of bits and bytes, and whole algorithms were invented just to squeeze a few more characters into a fixed block of memory. Today storage is cheap, but the problem has not gone away. The web moves trillions of messages a day across networks that cost real money, and every megabyte saved is a megabyte that does not have to travel, be cached, or be stored.\n\nText compression works because natural language is wildly redundant. The letter "e" appears far more often than the letter "z". The word "the" is so common in English that it makes up about seven percent of everything we write. Words repeat, phrases repeat, sentences echo one another. A good compression engine finds that redundancy and replaces it with shorter descriptions: instead of writing the same long word over and over, it writes a code that says "use that thing we saw before".\n\nThe engine in this project layers three techniques. First, a static dictionary turns the most frequent English words and phrases into single bytes. Second, the DEFLATE algorithm finds repeated patterns and encodes frequent bytes with fewer bits. Third, the byte stream is packed into Unicode characters so that the final string is short enough to paste anywhere. Put together, these layers routinely shorten ordinary text by seventy to eighty percent, and the original can always be restored with no loss at all.',
    json: JSON.stringify({
      app: { name: 'text-compression-engine', version: '1.1.0', license: 'MIT' },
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
    }, null, 2),
    log: ('INFO  worker heartbeat ok latency=12ms target=/api/v1/items\n' +
      'DEBUG cache hit key=user:42:profile bytes=1024\n').repeat(15) +
      'WARN  slow query duration=850ms query="SELECT * FROM items"\n'
  };

  function fmt(n) { return n.toLocaleString('en-US'); }

  function updateCount() {
    var str = els.input.value;
    var bytes = new TextEncoder().encode(str).length;
    els.inputCount.textContent = fmt(str.length) + ' chars · ' + fmt(bytes) + ' bytes';
  }

  function updateCountDecomp() {
    els.compressedCount.textContent = fmt(els.compressedIn.value.length) + ' chars';
  }

  function show(panel, on) { panel.classList.toggle('hidden', !on); }

  function setError(panel, msg) {
    if (msg) { panel.textContent = msg; show(panel, true); }
    else { panel.textContent = ''; show(panel, false); }
  }

  function getEncoding() {
    return document.querySelector('input[name="encoding"]:checked').value;
  }

  function busy(btn, on, label) {
    btn.disabled = on;
    if (on) { btn.dataset.label = btn.textContent; btn.textContent = 'Working…'; }
    else if (btn.dataset.label) { btn.textContent = btn.dataset.label; }
  }

  function encodeBytesBadge(before, after) {
    var diff = after - before;
    if (diff === 0) return 'no change';
    return (diff > 0 ? '+' : '−') + fmt(Math.abs(diff)) + ' bytes';
  }

  /* ---------------- compress flow ---------------- */

  function doCompress() {
    var text = els.input.value;
    setError(els.compressError, '');
    if (text.length === 0) {
      setError(els.compressError, 'Type some text first — there is nothing to compress yet.');
      return;
    }
    show(els.result, false);
    busy(els.btnCompress, true);

    TCE.compress(text, {
      outputEncoding: getEncoding(),
      canonicalize: els.canonicalize.checked
    }).then(function (res) {
      busy(els.btnCompress, false);

      els.statOriginal.textContent =
        fmt(res.originalChars) + ' chars · ' + fmt(res.originalBytes) + ' bytes';
      els.statCompressed.textContent =
        fmt(res.compressedChars) + ' chars · ' + fmt(res.compressedBytes) + ' bytes';
      els.statReduction.textContent =
        (res.reduction >= 0 ? res.reduction.toFixed(1) : '+' + Math.abs(res.reduction).toFixed(1)) + '%';
      els.statBytes.textContent = encodeBytesBadge(res.originalBytes, res.compressedBytes);
      els.statMode.textContent = res.modeLabel +
        (res.canonicalized ? ' · NFC-canonicalized' : '');
      els.output.value = res.output;
      els.barFill.style.width = Math.max(0, Math.min(100, res.reduction)) + '%';
      els.statReduction.classList.toggle('positive', res.reduction >= 0);
      els.statReduction.classList.toggle('negative', res.reduction < 0);
      show(els.result, true);

      // automatic round-trip verification
      els.verifyBadge.textContent = '⏳ verifying…';
      els.verifyBadge.className = 'verify-badge';
      show(els.verifyBadge, true);
      TCE.decompress(res.output).then(function (d) {
        if (d.text === text) {
          els.verifyBadge.textContent = '✓ Round-trip verified — restores exactly';
          els.verifyBadge.className = 'verify-badge ok';
        } else {
          els.verifyBadge.textContent = '✗ Round-trip mismatch';
          els.verifyBadge.className = 'verify-badge fail';
        }
      }).catch(function (err) {
        els.verifyBadge.textContent = '✗ ' + err.message;
        els.verifyBadge.className = 'verify-badge fail';
      });
    }).catch(function (err) {
      busy(els.btnCompress, false);
      setError(els.compressError, 'Compression failed: ' + err.message);
    });
  }

  /* ---------------- decompress flow ---------------- */

  function doDecompress() {
    var str = els.compressedIn.value;
    setError(els.decompressError, '');
    if (str.trim().length === 0) {
      setError(els.decompressError, 'Paste a compressed TCE string first (it starts with t., z., d., g., p. or r.).');
      return;
    }
    show(els.restored, false);
    busy(els.btnDecompress, true);

    TCE.decompress(str).then(function (res) {
      busy(els.btnDecompress, false);
      els.restoredOutput.value = res.text;
      els.statRestored.textContent =
        fmt(res.restoredChars) + ' chars · ' + fmt(res.restoredBytes) + ' bytes';
      els.statIntegrity.textContent = '✓ restored ' +
        (res.restoredChars > 0 ? Math.round((1 - str.replace(/\s/g, '').length / res.restoredChars) * 1000) / 10 : 0) +
        '% shorter input';
      show(els.restored, true);
    }).catch(function (err) {
      busy(els.btnDecompress, false);
      setError(els.decompressError, err.message);
    });
  }

  /* ---------------- clipboard ---------------- */

  function copyText(btn, text, okLabel) {
    function done(label) {
      var prev = btn.textContent;
      btn.textContent = label;
      setTimeout(function () { btn.textContent = prev; }, 1400);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(okLabel); },
        function () { fallback(); });
    } else { fallback(); }
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(okLabel); }
      catch (e) { done('Copy failed'); }
      document.body.removeChild(ta);
    }
  }

  /* ---------------- wiring ---------------- */

  els.input.addEventListener('input', updateCount);
  els.compressedIn.addEventListener('input', updateCountDecomp);
  els.btnCompress.addEventListener('click', doCompress);
  els.btnDecompress.addEventListener('click', doDecompress);
  els.input.addEventListener('keydown', function (e) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') doCompress();
  });
  els.compressedIn.addEventListener('keydown', function (e) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') doDecompress();
  });

  document.querySelectorAll('.chip[data-sample]').forEach(function (chip) {
    chip.addEventListener('click', function () {
      els.input.value = SAMPLES[chip.dataset.sample];
      updateCount();
      show(els.result, false);
      setError(els.compressError, '');
      els.input.focus();
    });
  });

  els.btnCopy.addEventListener('click', function () {
    copyText(els.btnCopy, els.output.value, '✓ Copied');
  });
  els.btnCopy2.addEventListener('click', function () {
    copyText(els.btnCopy2, els.restoredOutput.value, '✓ Copied');
  });
  els.btnToDecomp.addEventListener('click', function () {
    els.compressedIn.value = els.output.value;
    updateCountDecomp();
    els.compressedIn.scrollIntoView({ behavior: 'smooth', block: 'center' });
    els.compressedIn.focus();
  });
  els.btnFromComp.addEventListener('click', function () {
    els.compressedIn.value = els.output.value;
    updateCountDecomp();
  });

  updateCount();
  updateCountDecomp();
})();
