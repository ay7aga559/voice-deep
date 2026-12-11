/* صوت أعمق — كل المعالجة جوه المتصفح بمحرك ffmpeg.wasm (single-threaded). */
(function () {
  'use strict';

  var CORE_BASES = [
    'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/umd/',
    'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd/'
  ];
  var CACHE_NAME = 'voice-deep-core-0.12.6';
  var MAX_BYTES = 80 * 1024 * 1024;
  // engine start (wasm compile) can hang on a weak device; never leave the page stuck
  var ENGINE_START_TIMEOUT = (typeof window.ENGINE_TIMEOUT_MS === 'number' && window.ENGINE_TIMEOUT_MS > 0)
    ? window.ENGINE_TIMEOUT_MS
    : 90000;

  var HINTS = {
    '-2': 'خفيف: أعمق شوية بس، وأقرب لصوتك الأصلي.',
    '-3': '<bdi dir="ltr">−3</bdi> هو العمق اللي عجبك: أعمق من صوتك من غير ما يبان معالج.',
    '-4': 'أعمق من المتوسط، وبيفضل طبيعي.'
  };

  function $(id) { return document.getElementById(id); }

  var el = {
    drop: $('drop'), input: $('file'), info: $('fileinfo'), fname: $('fname'), fmeta: $('fmeta'),
    change: $('change'), depths: $('depths'), dhint: $('dhint'), go: $('go'),
    styles: $('styles'), shint: $('shint'), stylecard: $('stylecard'), depthcard: $('depthcard'),

    prog: $('prog'), bar: $('bar'), ptext: $('ptext'), err: $('err'),
    res: $('res'), player: $('player'), dur: $('dur'), dlmp3: $('dlmp3')
  };

  var S = {
    file: null, depth: -3, style: 'deep', ff: null, coreBase: CORE_BASES[0], engine: null,
    inDur: 0, probed: 0, probing: false, phase: '', outUrl: null, mp3Url: null, busy: false,

  };

  /* ---------- helpers ---------- */

  function fmt(sec) {
    if (!isFinite(sec) || sec <= 0) return '—';
    var s = Math.floor(sec + 0.02);
    var m = Math.floor(s / 60);
    var r = s % 60;
    if (m >= 60) {
      var h = Math.floor(m / 60);
      m = m % 60;
      return h + ':' + (m < 10 ? '0' + m : m) + ':' + (r < 10 ? '0' + r : r);
    }
    return m + ':' + (r < 10 ? '0' + r : r);
  }

  function mb(bytes) { return (bytes / 1048576).toFixed(1) + ' ميجا'; }

  function baseName(name) { return String(name || 'audio').replace(/\.[^.]+$/, ''); }

  function extOf(name) {
    var m = /\.([a-z0-9]{1,5})$/i.exec(String(name || ''));
    var ext = m ? m[1].toLowerCase() : 'bin';
    if (['mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac', 'amr', '3gp', 'webm', 'mp4', 'm4b', 'wma', 'aiff', 'aif'].indexOf(ext) === -1) return 'bin';
    return ext;
  }

  function setProgress(p, text) {
    var v = Math.max(0, Math.min(1, p));
    el.bar.style.width = (v * 100).toFixed(1) + '%';
    if (text) el.ptext.textContent = text;
  }

  function showErr(msg) {
    el.err.textContent = msg;
    el.err.hidden = false;
  }

  function hideErr() { el.err.hidden = true; }

  function mediaDuration(url) {
    return new Promise(function (resolve) {
      var a = new Audio();
      var done = false;
      function finish(v) { if (!done) { done = true; resolve(v); } }
      a.preload = 'metadata';
      a.onloadedmetadata = function () {
        var d = isFinite(a.duration) ? a.duration : 0;
        finish(d);
        try { a.src = ''; } catch (e) {}
      };
      a.onerror = function () { finish(0); };
      setTimeout(function () { finish(isFinite(a.duration) ? a.duration : 0); }, 4000);
      a.src = url;
    });
  }

  function fetchWithProgress(url, onp) {
    return fetch(url).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var total = Number(res.headers.get('content-length') || 0);
      if (!res.body || !res.body.getReader) return res.blob();
      var reader = res.body.getReader();
      var chunks = [];
      var got = 0;
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) return new Blob(chunks, { type: 'application/wasm' });
          chunks.push(r.value);
          got += r.value.length;
          onp(total ? Math.min(1, got / total) : 0);
          return pump();
        });
      }
      return pump();
    });
  }

  /* ---------- engine ---------- */

  function getCoreBlob(onp) {
    var cached = null;
    return (function () {
      try {
        return caches.open(CACHE_NAME).then(function (c) {
          return c.match('core.wasm');
        }).catch(function () { return null; });
      } catch (e) { return Promise.resolve(null); }
    })().then(function (hit) {
      if (hit) { onp(1); return hit.blob(); }
      var i = 0;
      function tryBase() {
        if (i >= CORE_BASES.length) throw new Error('تعذر تنزيل المحرك');
        var base = CORE_BASES[i++];
        return fetchWithProgress(base + 'ffmpeg-core.wasm', onp).then(function (blob) {
          S.coreBase = base;
          try {
            caches.open(CACHE_NAME).then(function (c) { c.put('core.wasm', new Response(blob)); }).catch(function () {});
          } catch (e) {}
          return blob;
        }).catch(function () { return tryBase(); });
      }
      return tryBase();
    });
  }

  function ensureEngine() {
    if (S.engine) return S.engine;
    if (typeof FFmpegWASM === 'undefined' || !FFmpegWASM.FFmpeg) {
      return Promise.reject(new Error('محرك المعالجة مش محمّل'));
    }
    S.engine = getCoreBlob(function (r) {
      setProgress(0.02 + r * 0.46, r < 1
        ? 'بنزّل محرك المعالجة… ' + Math.round(r * 100) + '%'
        : 'بنشغّل المحرك…');
    }).then(function (blob) {
      var wasmUrl = URL.createObjectURL(blob);
      var ff = new FFmpegWASM.FFmpeg();
      ff.on('log', function (e) { onLog(e && e.message); });
      ff.on('progress', function (e) {
        if (S.phase !== 'run') return;
        var p = Math.max(0, Math.min(1, (e && e.progress) || 0));
        setProgress(0.52 + p * 0.44, 'بنعالج الصوت… ' + Math.round(p * 100) + '%');
      });
      return Promise.race([
        ff.load({ coreURL: S.coreBase + 'ffmpeg-core.js', wasmURL: wasmUrl }),
        new Promise(function (_, reject) {
          setTimeout(function () { reject(new Error('engine-timeout')); }, ENGINE_START_TIMEOUT);
        })
      ]).then(function () {
        S.ff = ff;
        return ff;
      });
    });
    S.engine.catch(function () { S.engine = null; });
    return S.engine;
  }

  function onLog(msg) {
    if (!msg) return;
    if (S.probing) {
      var m = /Duration:\s*(\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(msg);
      if (m) S.probed = (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
    }
  }

  function probeDuration(ff, name) {
    S.probing = true;
    S.probed = 0;
    S.phase = 'probe';
    return ff.exec(['-hide_banner', '-i', name]).catch(function () { return 1; }).then(function () {
      S.probing = false;
      S.phase = '';
      return S.probed;
    });
  }

  /* ---------- the sound ---------- */

  function buildFilters(depth, dur, style) {
    var parts;
    if (style === 'announcer') {
      // matched by measurement against the reference clip: band-passed PA
      // presence (+16 dB around 1.4 kHz, steep below 450 Hz and above 6 kHz),
      // then pushed into a limiter for the announcer's controlled peaks.
      parts = [
        'highpass=f=450',
        'equalizer=f=1400:width_type=q:w=0.7:g=16',
        'lowpass=f=6000',
        'treble=f=6000:g=-4',
        'loudnorm=I=-16:TP=-1.5:LRA=11',
        'aresample=44100',
        'volume=6dB',
        'alimiter=limit=0.9:attack=5:release=200:level=0'
      ];
    } else {
      var r = Math.pow(2, depth / 12);
      var rate = Math.round(44100 * r);
      var tempo = (44100 / rate).toFixed(6);
      parts = [
        'asetrate=' + rate,
        'aresample=44100',
        'atempo=' + tempo,
        'highpass=f=80',
        'loudnorm=I=-16:TP=-1.5:LRA=11',
        'aresample=44100'
      ];
    }
    if (dur && isFinite(dur) && dur > 0.1) {
      parts.push('apad', 'atrim=0:' + dur.toFixed(3), 'asetpts=PTS-STARTPTS');
    }
    return parts.join(',');
  }

  /* ---------- file selection ---------- */

  function onPick(file) {
    if (!file) return;
    hideErr();
    el.res.hidden = true;
    S.file = file;
    S.inDur = 0;
    el.fname.textContent = file.name;
    el.fmeta.textContent = mb(file.size);
    el.info.hidden = false;
    el.drop.hidden = true;
    el.go.disabled = false;
    el.go.textContent = 'خلّي الصوت أعمق';

    if (file.size > MAX_BYTES) {
      showErr('الملف كبير (' + mb(file.size) + '). جرّب تسجيل أقصر من 80 ميجا عشان المعالجة تخلص على التليفون.');
      el.go.disabled = true;
      return;
    }

    var url = URL.createObjectURL(file);
    mediaDuration(url).then(function (d) {
      if (d) S.inDur = d;
      el.fmeta.textContent = mb(file.size) + (d ? ' · ' + fmt(d) : '');
      URL.revokeObjectURL(url);
    });

    ensureEngine().catch(function () { /* retried at process time */ });
  }

  function resetFile() {
    S.file = null;
    S.inDur = 0;
    el.input.value = '';
    el.info.hidden = true;
    el.drop.hidden = false;
    el.go.disabled = true;
    el.res.hidden = true;
    hideErr();
    el.prog.hidden = true;
  }

  /* ---------- processing ---------- */

  function process() {
    if (S.busy || !S.file) return;
    var file = S.file;
    S.busy = true;
    hideErr();
    el.res.hidden = true;
    el.go.disabled = true;
    el.go.textContent = 'بشتغل…';
    el.prog.hidden = false;
    setProgress(0.01, 'بنجهّز…');

    var inName = 'in.' + extOf(file.name);
    var outName = 'out.wav';
    var m4aName = 'out.m4a';

    ensureEngine().then(function (ff) {
      return file.arrayBuffer().then(function (buf) {
        return ff.writeFile(inName, new Uint8Array(buf));
      }).then(function () {
        return probeDuration(ff, inName);
      }).then(function (probed) {
        var dur = probed || S.inDur || 0;
        // the ffmpeg log only reports centiseconds; when the browser's own
        // metadata agrees closely, its value is the more precise length.
        if (probed && S.inDur && Math.abs(S.inDur - probed) <= 0.06) dur = S.inDur;
        if (dur) S.inDur = dur;
        S.phase = 'run';
        setProgress(0.52, 'بنعالج الصوت…');
        return ff.exec([
          '-hide_banner', '-y',
          '-i', inName,
          '-filter:a', buildFilters(S.depth, dur, S.style),
          '-ar', '44100',
          '-c:a', 'pcm_s16le',
          outName
        ]).then(function (code) {
          if (code !== 0) throw new Error('ffmpeg exit ' + code);
          return ff.readFile(outName);
        });
      }).then(function (out) {
        if (!out || !out.length) throw new Error('ملف فاضي');
        var wavBlob = new Blob([out], { type: 'audio/wav' });
        setProgress(0.9, 'بنعمل نسخة m4a…');
        return ff.exec([
          '-hide_banner', '-y', '-i', outName,
          '-c:a', 'aac', '-b:a', '128k',
          m4aName
        ]).then(function (code2) {
          if (code2 !== 0) throw new Error('m4a exit ' + code2);
          return ff.readFile(m4aName);
        }).then(function (m4a) {
          if (!m4a || !m4a.length) throw new Error('m4a فاضي');
          var mp3Blob = new Blob([m4a], { type: 'audio/mp4' });
          if (S.outUrl) { try { URL.revokeObjectURL(S.outUrl); } catch (e) {} }
          if (S.mp3Url) { try { URL.revokeObjectURL(S.mp3Url); } catch (e) {} }
          S.outUrl = URL.createObjectURL(wavBlob);
          S.mp3Url = URL.createObjectURL(mp3Blob);
          el.player.src = S.outUrl;
          el.player.hidden = false;
          el.dlmp3.href = S.mp3Url;
          el.dlmp3.download = baseName(file.name) + (S.style === 'announcer' ? '-مذيع الملعب' : '-أعمق') + '.m4a';
          return mediaDuration(S.mp3Url).then(function (d) {
            showResult(S.inDur, d, mp3Blob.size);
          });
        });
      }).then(function () {
        return ff.deleteFile(inName).catch(function () {});
      }).then(function () {
        return ff.deleteFile(outName).catch(function () {});
      }).then(function () {
        return ff.deleteFile(m4aName).catch(function () {});
      });
    }).then(function () {
      setProgress(1, 'خلصنا ✓');
      el.go.textContent = 'خلّي الصوت أعمق تاني';
      el.go.disabled = false;
      S.busy = false;
      S.phase = '';
    }).catch(function (e) {
      if (window.console) console.error(e);
      S.busy = false;
      S.phase = '';
      el.prog.hidden = true;
      el.go.textContent = 'جرّب تاني';
      el.go.disabled = false;
      if (e && e.message === 'engine-timeout') {
        showErr('محرك المعالجة واقف مش بيشتغل. اعمل تحديث للصفحة (Reload) وجرّب تاني، ولو المشكلة فضلت جرّب تفتحها في كروم.');
        el.go.textContent = 'جرّب تاني';
        return;
      }
      showErr('مش قادرين نقرا الملف ده أو نعالجه. اتأكد إنه ملف صوتي سليم (mp3 · m4a · wav · ogg)، ولو التسجيل طويل جرّب حتة أقصر.');
    });
  }

  function showResult(inDur, mp3Dur, mp3Size) {
    var ok = inDur > 0.2 && mp3Dur > 0.2 && Math.abs(inDur - mp3Dur) <= 0.15;
    el.dur.textContent = '';

    var line1 = document.createElement('span');
    var label = document.createElement('span');
    label.textContent = 'الطول زي الأصل: ';
    var times = document.createElement('bdi');
    times.setAttribute('dir', 'ltr');
    times.textContent = fmt(inDur);
    line1.appendChild(label);
    line1.appendChild(times);
    if (ok) {
      var same = document.createElement('span');
      same.className = 'same';
      same.textContent = ' ✓';
      line1.appendChild(same);
    } else {
      var warn = document.createElement('span');
      warn.textContent = ' (m4a ' + fmt(mp3Dur) + ')';
      line1.appendChild(warn);
    }

    var line2 = document.createElement('span');
    line2.className = 'dursize';
    line2.textContent = 'm4a ' + mb(mp3Size);

    el.dur.appendChild(line1);
    el.dur.appendChild(line2);

    el.res.hidden = false;
    if (el.res.scrollIntoView) {
      try { el.res.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) {}
    }
  }


  /* ---------- wiring ---------- */

  el.input.addEventListener('change', function () {
    if (el.input.files && el.input.files[0]) onPick(el.input.files[0]);
  });

  el.change.addEventListener('click', function (ev) {
    ev.preventDefault();
    resetFile();
  });

  el.depths.addEventListener('click', function (ev) {
    var btn = ev.target.closest ? ev.target.closest('.depth') : null;
    if (!btn) return;
    S.depth = Number(btn.getAttribute('data-d'));
    Array.prototype.forEach.call(el.depths.querySelectorAll('.depth'), function (x) {
      var on = x === btn;
      x.classList.toggle('is-on', on);
      x.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    el.dhint.innerHTML = HINTS[String(S.depth)] || '';
    if (!el.res.hidden) el.res.hidden = true;
  });

  el.styles.addEventListener('click', function (ev) {
    var btn = ev.target.closest ? ev.target.closest('.depth') : null;
    if (!btn) return;
    S.style = btn.getAttribute('data-s') || 'deep';
    Array.prototype.forEach.call(el.styles.querySelectorAll('.depth'), function (x) {
      var on = x === btn;
      x.classList.toggle('is-on', on);
      x.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    el.depthcard.hidden = S.style === 'announcer';
    el.shint.textContent = S.style === 'announcer'
      ? 'مذيع الملعب: حضور قوي في الوسط ومساحة زي مكبّر الصوت، وطبقة صوتك زي ما هي.'
      : 'صوت أعمق بيغيّر طبقة صوتك، ومذيع الملعب بيدي حضور وإيكو زي مكبّر الصوت في الملعب من غير ما يغيّر طبقة صوتك.';
    if (!el.res.hidden) el.res.hidden = true;
  });

  el.go.addEventListener('click', process);

  ['dragenter', 'dragover'].forEach(function (t) {
    el.drop.addEventListener(t, function (ev) { ev.preventDefault(); el.drop.classList.add('over'); });
  });
  ['dragleave', 'dragend'].forEach(function (t) {
    el.drop.addEventListener(t, function () { el.drop.classList.remove('over'); });
  });
  el.drop.addEventListener('drop', function (ev) {
    ev.preventDefault();
    el.drop.classList.remove('over');
    var f = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
    if (f) onPick(f);
  });
  window.addEventListener('dragover', function (e) { e.preventDefault(); });
  window.addEventListener('drop', function (e) { e.preventDefault(); });
})();
