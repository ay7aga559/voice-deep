/* صوت أعمق v2 — محرك استماع مباشر بـ Web Audio، والتصدير بيعدّي نفس الجراف. */
(function () {
  'use strict';

  var CORE_BASES = [
    'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/umd/',
    'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd/'
  ];
  var CACHE_NAME = 'voice-deep-core-0.12.6';
  var ENGINE_START_TIMEOUT = 90000;
  var MAX_BYTES = 80 * 1024 * 1024;

  function $(id) { return document.getElementById(id); }

  var el = {
    drop: $('drop'), file: $('file'), fileinfo: $('fileinfo'), fname: $('fname'), fmeta: $('fmeta'),
    change: $('change'), playcard: $('playcard'), play: $('play'), bar: $('bar'), time: $('time'),
    ctlcard: $('ctlcard'), fxcard: $('fxcard'), expcard: $('expcard'),
    pitch: $('pitch'), pitchv: $('pitchv'), speed: $('speed'), speedv: $('speedv'),
    bass: $('bass'), bassv: $('bassv'), presence: $('presence'), presencev: $('presencev'),
    treble: $('treble'), treblev: $('treblev'),
    reverb: $('reverb'), reverbv: $('reverbv'), echo: $('echo'), echov: $('echov'),
    width: $('width'), widthv: $('widthv'), drive: $('drive'), drivev: $('drivev'),
    annbtn: $('annbtn'), reset: $('reset'),
    exportBtn: $('export'), prog: $('prog'), pbar: $('pbar'), ptext: $('ptext'), err: $('err'), dl: $('dl')
  };

  var DEFAULTS = { pitch: 0, speed: 1, bass: 0, presence: 0, treble: 0, reverb: 0, echo: 0, width: 1, drive: 0 };

  var S = {
    ctx: null, buffer: null, chain: null, src: null, playing: false, startedAt: 0, raf: 0,
    announcer: false, ff: null, engine: null, coreBase: CORE_BASES[0], outUrl: null, busy: false,
    makeup: 1
  };

  function fmt(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    var m = Math.floor(sec / 60);
    var s = Math.floor(sec % 60);
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function mb(bytes) { return (bytes / (1024 * 1024)).toFixed(1) + ' ميجا'; }

  function showErr(msg) { el.err.textContent = msg; el.err.hidden = false; }
  function hideErr() { el.err.hidden = true; }

  function setProgress(ratio, text) {
    el.prog.hidden = false;
    el.pbar.style.width = Math.round(Math.max(0, Math.min(1, ratio)) * 100) + '%';
    if (text) el.ptext.textContent = text;
  }

  function readParams() {
    return {
      pitch: parseFloat(el.pitch.value),
      speed: parseFloat(el.speed.value),
      bass: parseFloat(el.bass.value),
      presence: parseFloat(el.presence.value),
      treble: parseFloat(el.treble.value),
      reverb: parseFloat(el.reverb.value),
      echo: parseFloat(el.echo.value),
      width: parseFloat(el.width.value),
      drive: parseFloat(el.drive.value),
      announcer: S.announcer
    };
  }

  function driveCurve(amount) {
    var n = 1024;
    var curve = new Float32Array(n);
    var g = 1 + amount * 6;
    for (var i = 0; i < n; i++) {
      var x = (i / (n - 1)) * 2 - 1;
      // soft saturation: pre-gain into tanh, capped at 0.9 so it never clips
      curve[i] = 0.8 * Math.tanh(g * x);
    }
    return curve;
  }

  function safetyCurve() {
    var n = 4096;
    var curve = new Float32Array(n);
    var knee = 0.7, top = 0.99;
    for (var i = 0; i < n; i++) {
      var x = (i / (n - 1)) * 2 - 1;
      var a = Math.abs(x);
      var y = a <= knee ? a : knee + (top - knee) * Math.tanh((a - knee) / (top - knee));
      curve[i] = x < 0 ? -y : y;
    }
    return curve;
  }

  function makeIR(ctx, seconds, decay) {
    var len = Math.max(1, Math.floor(ctx.sampleRate * seconds));
    var ir = ctx.createBuffer(2, len, ctx.sampleRate);
    var seed = 987654321;
    function rnd() {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return (seed / 4294967296) * 2 - 1;
    }
    for (var c = 0; c < 2; c++) {
      var d = ir.getChannelData(c);
      for (var i = 0; i < len; i++) {
        var t = i / len;
        d[i] = rnd() * Math.pow(1 - t, decay);
      }
    }
    return ir;
  }

  /* ---------- the graph, shared by live playback and the offline render ---------- */

  function buildChain(ctx, p) {
    var pitch = new AudioWorkletNode(ctx, 'pitch-shift', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2]
    });

    var hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.Q.value = 0.707;

    var bass = ctx.createBiquadFilter();
    bass.type = 'lowshelf';
    bass.frequency.value = 120;

    var pres = ctx.createBiquadFilter();
    pres.type = 'peaking';

    var treble = ctx.createBiquadFilter();
    treble.type = 'highshelf';
    treble.frequency.value = 4000;

    var lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 0.707;

    var shaper = ctx.createWaveShaper();
    shaper.oversample = '2x';

    var echoDry = ctx.createGain();
    var delay = ctx.createDelay(1.5);
    var fb = ctx.createGain();
    var echoWet = ctx.createGain();
    var echoSum = ctx.createGain();

    var revDry = ctx.createGain();
    var conv = ctx.createConvolver();
    var revWet = ctx.createGain();
    var revSum = ctx.createGain();

    var split = ctx.createChannelSplitter(2);
    var midL = ctx.createGain(); midL.gain.value = 0.5;
    var midR = ctx.createGain(); midR.gain.value = 0.5;
    var sideL = ctx.createGain(); sideL.gain.value = 0.5;
    var sideR = ctx.createGain(); sideR.gain.value = -0.5;
    var mid = ctx.createGain();
    var side = ctx.createGain();
    var sideW = ctx.createGain();
    var invSide = ctx.createGain(); invSide.gain.value = -1;
    var merger = ctx.createChannelMerger(2);

    var master = ctx.createGain();
    master.gain.value = S.makeup;

    var limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.1;

    // last-resort safety clip so a stack of effects can never run past full scale
    var safety = ctx.createWaveShaper();
    safety.curve = safetyCurve();

    pitch.connect(hp);
    hp.connect(bass);
    bass.connect(pres);
    pres.connect(treble);
    treble.connect(lp);
    lp.connect(shaper);

    shaper.connect(echoDry);
    echoDry.connect(echoSum);
    shaper.connect(delay);
    delay.connect(echoWet);
    echoWet.connect(echoSum);
    delay.connect(fb);
    fb.connect(delay);

    echoSum.connect(revDry);
    revDry.connect(revSum);
    echoSum.connect(conv);
    conv.connect(revWet);
    revWet.connect(revSum);

    revSum.connect(split);
    split.connect(midL, 0);
    split.connect(midR, 1);
    midL.connect(mid);
    midR.connect(mid);
    split.connect(sideL, 0);
    split.connect(sideR, 1);
    sideL.connect(side);
    sideR.connect(side);
    side.connect(sideW);

    mid.connect(merger, 0, 0);
    sideW.connect(merger, 0, 0);
    mid.connect(merger, 0, 1);
    sideW.connect(invSide);
    invSide.connect(merger, 0, 1);

    merger.connect(master);
    master.connect(limiter);
    limiter.connect(safety);
    safety.connect(ctx.destination);

    conv.buffer = makeIR(ctx, 2.6, 2.4);

    var chain = {
      input: pitch, pitch: pitch, hp: hp, bass: bass, pres: pres, treble: treble, lp: lp,
      shaper: shaper, delay: delay, fb: fb, echoWet: echoWet, revWet: revWet,
      sideW: sideW, master: master, limiter: limiter, safety: safety
    };
    applyParams(chain, p);
    return chain;
  }


  function applyParams(n, p) {
    if (!n) return;
    // the source's playbackRate carries the speed change (and shifts pitch with it),
    // so the shifter compensates: net pitch depends only on the semitone control
    n.pitch.parameters.get('ratio').value = Math.pow(2, p.pitch / 12) / p.speed;
    n.bass.gain.value = p.bass;
    n.pres.frequency.value = p.announcer ? 1400 : 2500;
    n.pres.Q.value = p.announcer ? 0.7 : 1;
    n.pres.gain.value = p.presence + (p.announcer ? 16 : 0);
    n.treble.gain.value = p.treble + (p.announcer ? -4 : 0);
    n.hp.frequency.value = p.announcer ? 450 : 20;
    n.lp.frequency.value = p.announcer ? 6000 : 20000;
    n.shaper.curve = driveCurve(p.drive);
    n.delay.delayTime.value = 0.28;
    n.fb.gain.value = 0.3;
    n.echoWet.gain.value = p.echo * 0.8;
    n.revWet.gain.value = p.reverb * 0.9;
    n.sideW.gain.value = p.width;
  }

  /* ---------- live playback ---------- */

  function ensureCtx() {
    if (!S.ctx) {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      S.ctx = new Ctx();
    }
    if (S.ctx.state === 'suspended') S.ctx.resume();
    return S.ctx;
  }

  var ICON_PLAY = '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"></path></svg>';
  var ICON_STOP = '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"></rect></svg>';

  function teardown() {
    if (S.raf) { cancelAnimationFrame(S.raf); S.raf = 0; }
    if (S.src) {
      var src = S.src;
      src.onended = null;
      try { src.stop(); } catch (e) {}
      try { src.disconnect(); } catch (e) {}
      S.src = null;
    }
    S.playing = false;
  }


  function stopPlayback() {
    teardown();
    el.bar.style.width = '0%';
    el.time.textContent = S.buffer ? fmt(S.buffer.duration / parseFloat(el.speed.value)) : '0:00';
    el.play.innerHTML = ICON_PLAY;
    el.play.setAttribute('aria-label', 'تشغيل');
  }

  function tick() {
    if (!S.playing || !S.ctx) return;
    var p = readParams();
    var total = S.buffer.duration / p.speed;
    var t = S.ctx.currentTime - S.startedAt;
    if (t >= total) { stopPlayback(); return; }
    el.bar.style.width = Math.min(100, (t / total) * 100) + '%';
    el.time.textContent = fmt(t);
    S.raf = requestAnimationFrame(tick);
  }

  function startPlayback() {
    if (!S.buffer) return;
    stopPlayback();
    var ctx = ensureCtx();
    var p = readParams();
    if (!S.chain) S.chain = buildChain(ctx, p);
    else applyParams(S.chain, p);

    // a brand new source for every play, wired into the same processing chain
    var src = ctx.createBufferSource();
    src.buffer = S.buffer;
    src.playbackRate.value = p.speed;
    src.connect(S.chain.input);
    S.src = src;
    src.onended = function () {
      if (S.src === src) stopPlayback();
    };
    src.start(0);
    S.playing = true;
    S.startedAt = ctx.currentTime;
    el.play.innerHTML = ICON_STOP;
    el.play.setAttribute('aria-label', 'إيقاف');
    tick();
  }


  function updateLive() {
    if (!S.chain) return;
    var p = readParams();
    applyParams(S.chain, p);
    if (S.src) { try { S.src.playbackRate.value = p.speed; } catch (e) {} }
  }

  /* ---------- decoding the picked file ---------- */

  function onPick(file) {
    if (!file) return;
    hideErr();
    el.dl.hidden = true;
    el.prog.hidden = true;
    el.fname.textContent = file.name;
    el.fmeta.textContent = mb(file.size);
    el.fileinfo.hidden = false;
    el.drop.hidden = true;

    if (file.size > MAX_BYTES) {
      showErr('الملف كبير (' + mb(file.size) + '). جرّب تسجيل أقصر من 80 ميجا.');
      return;
    }

    var ctx = ensureCtx();
    file.arrayBuffer().then(function (buf) {
      return new Promise(function (resolve, reject) {
        ctx.decodeAudioData(buf, resolve, reject);
      });
    }).then(function (audioBuffer) {
      S.buffer = audioBuffer;
      var ch0 = audioBuffer.getChannelData(0);
      var step = Math.max(1, Math.floor(ch0.length / 20000));
      var sum = 0, cnt = 0;
      for (var i = 0; i < ch0.length; i += step) { sum += ch0[i] * ch0[i]; cnt++; }
      var rms = Math.sqrt(sum / Math.max(1, cnt));
      S.makeup = Math.max(0.7, Math.min(2.5, 0.125 / Math.max(0.01, rms)));
      el.fmeta.textContent = mb(file.size) + ' · ' + fmt(audioBuffer.duration);
      el.playcard.hidden = false;
      el.ctlcard.hidden = false;
      el.fxcard.hidden = false;
      el.expcard.hidden = false;
      el.time.textContent = fmt(audioBuffer.duration / parseFloat(el.speed.value));
      return ctx.audioWorklet.addModule('pitch-worklet.js');
    }).catch(function (e) {
      console.error(e);
      showErr('مش قادرين نقرا الملف ده. اتأكد إنه ملف صوتي سليم (mp3 · m4a · wav · ogg).');
    });
  }

  /* ---------- export: same graph, offline render ---------- */

  function encodeWav(buffer) {
    var ch = buffer.numberOfChannels;
    var len = buffer.length;
    var frames = len * ch;
    var out = new DataView(new ArrayBuffer(44 + frames * 2));
    var sr = buffer.sampleRate;
    function str(off, s) { for (var i = 0; i < s.length; i++) out.setUint8(off + i, s.charCodeAt(i)); }
    str(0, 'RIFF'); out.setUint32(4, 36 + frames * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); out.setUint32(16, 16, true); out.setUint16(20, 1, true);
    out.setUint16(22, ch, true); out.setUint32(24, sr, true);
    out.setUint32(28, sr * ch * 2, true); out.setUint16(32, ch * 2, true); out.setUint16(34, 16, true);
    str(36, 'data'); out.setUint32(40, frames * 2, true);
    var chans = [];
    for (var c = 0; c < ch; c++) chans.push(buffer.getChannelData(c));
    var off = 44;
    for (var i = 0; i < len; i++) {
      for (var c2 = 0; c2 < ch; c2++) {
        var s = Math.max(-1, Math.min(1, chans[c2][i]));
        out.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        off += 2;
      }
    }
    return new Uint8Array(out.buffer);
  }

  function fetchWithProgress(url, onProgress) {
    return fetch(url).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var total = Number(res.headers.get('content-length')) || 0;
      if (!res.body || !total) return res.arrayBuffer();
      var reader = res.body.getReader();
      var chunks = [];
      var got = 0;
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) {
            var all = new Uint8Array(got);
            var pos = 0;
            chunks.forEach(function (c) { all.set(c, pos); pos += c.length; });
            return all.buffer;
          }
          chunks.push(r.value);
          got += r.value.length;
          if (onProgress) onProgress(got / total);
          return pump();
        });
      }
      return pump();
    });
  }

  function getCoreBlob(onp) {
    return (function () {
      try {
        return caches.open(CACHE_NAME).then(function (c) { return c.match('core.wasm'); })
          .catch(function () { return null; });
      } catch (e) { return Promise.resolve(null); }
    })().then(function (hit) {
      if (hit) { onp(1); return hit.blob(); }
      var i = 0;
      function tryBase() {
        if (i >= CORE_BASES.length) throw new Error('تعذر تنزيل المحرك');
        var base = CORE_BASES[i++];
        return fetchWithProgress(base + 'ffmpeg-core.wasm', onp).then(function (buf) {
          S.coreBase = base;
          var blob = new Blob([buf]);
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
      return Promise.reject(new Error('محرك التصدير مش محمّل'));
    }
    S.engine = getCoreBlob(function (r) {
      setProgress(0.05 + r * 0.45, r < 1
        ? 'بنزّل محرك التصدير… ' + Math.round(r * 100) + '%'
        : 'بنشغّل المحرك…');
    }).then(function (blob) {
      var wasmUrl = URL.createObjectURL(blob);
      var ff = new FFmpegWASM.FFmpeg();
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

  function exportM4a() {
    if (S.busy || !S.buffer) return;
    var p = readParams();
    S.busy = true;
    hideErr();
    el.dl.hidden = true;
    el.exportBtn.disabled = true;
    setProgress(0.02, 'بنعمل نسخة باللي بتسمعه…');

    var dur = S.buffer.duration / p.speed;
    var off = new OfflineAudioContext(2, Math.max(1, Math.ceil(dur * 44100)), 44100);

    off.audioWorklet.addModule('pitch-worklet.js').then(function () {
      var chain = buildChain(off, p);
      var src = off.createBufferSource();
      src.buffer = S.buffer;
      src.playbackRate.value = p.speed;
      src.connect(chain.input);
      src.start(0);
      return off.startRendering();
    }).then(function (rendered) {
      setProgress(0.5, 'بنحوّل لـ m4a…');
      return ensureEngine().then(function (ff) {
        var wav = encodeWav(rendered);
        return ff.writeFile('in.wav', wav).then(function () {
          return ff.exec(['-hide_banner', '-y', '-i', 'in.wav', '-c:a', 'aac', '-b:a', '128k', 'out.m4a']);
        }).then(function (code) {
          if (code !== 0) throw new Error('ffmpeg exit ' + code);
          return ff.readFile('out.m4a');
        }).then(function (data) {
          var blob = new Blob([data], { type: 'audio/mp4' });
          if (S.outUrl) { try { URL.revokeObjectURL(S.outUrl); } catch (e) {} }
          S.outUrl = URL.createObjectURL(blob);
          el.dl.href = S.outUrl;
          el.dl.download = 'صوت-معدل.m4a';
          el.dl.hidden = false;
          setProgress(1, 'خلصنا ✓ ' + mb(blob.size));
        }).then(function () {
          return ff.deleteFile('in.wav').catch(function () {});
        }).then(function () {
          return ff.deleteFile('out.m4a').catch(function () {});
        });
      });
    }).catch(function (e) {
      console.error(e);
      el.prog.hidden = true;
      if (e && e.message === 'engine-timeout') {
        showErr('محرك التصدير واقف مش بيشتغل. اعمل تحديث للصفحة (Reload) وجرّب تاني.');
      } else {
        showErr('التصدير مش نجح. جرّب تاني، ولو فضل جرّب تحدّث الصفحة.');
      }
    }).then(function () {
      S.busy = false;
      el.exportBtn.disabled = false;
    });
  }

  /* ---------- wiring ---------- */

  function label() {
    el.pitchv.textContent = (parseFloat(el.pitch.value) > 0 ? '+' : '') + el.pitch.value;
    el.speedv.textContent = parseFloat(el.speed.value).toFixed(2) + '×';
    el.bassv.textContent = el.bass.value;
    el.presencev.textContent = el.presence.value;
    el.treblev.textContent = el.treble.value;
    el.reverbv.textContent = Math.round(parseFloat(el.reverb.value) * 100) + '%';
    el.echov.textContent = Math.round(parseFloat(el.echo.value) * 100) + '%';
    el.widthv.textContent = parseFloat(el.width.value).toFixed(1);
    el.drivev.textContent = Math.round(parseFloat(el.drive.value) * 100) + '%';
  }

  ['pitch', 'speed', 'bass', 'presence', 'treble', 'reverb', 'echo', 'width', 'drive'].forEach(function (k) {
    el[k].addEventListener('input', function () {
      label();
      updateLive();
      if (k === 'speed' && S.buffer) el.time.textContent = fmt(S.buffer.duration / parseFloat(el.speed.value));
    });
  });

  el.annbtn.addEventListener('click', function () {
    S.announcer = !S.announcer;
    el.annbtn.setAttribute('aria-checked', S.announcer ? 'true' : 'false');
    updateLive();
  });

  el.reset.addEventListener('click', function () {
    Object.keys(DEFAULTS).forEach(function (k) { el[k].value = DEFAULTS[k]; });
    S.announcer = false;
    el.annbtn.setAttribute('aria-checked', 'false');
    label();
    updateLive();
    if (S.buffer) el.time.textContent = fmt(S.buffer.duration / DEFAULTS.speed);
  });

  el.play.addEventListener('click', function () {
    if (S.playing) { stopPlayback(); } else { startPlayback(); }
  });

  el.drop.addEventListener('click', function () { el.file.click(); });
  el.change.addEventListener('click', function (ev) { ev.stopPropagation(); el.file.click(); });

  el.file.addEventListener('change', function () {
    if (el.file.files && el.file.files[0]) onPick(el.file.files[0]);
  });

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

  el.exportBtn.addEventListener('click', exportM4a);

  label();

  /* diagnostics used by the automated checks: only active with ?debug in the url */
  if (location.search.indexOf('debug') !== -1) {
    window.__v2 = {
      state: S,
      tap: function () {
        if (!S.chain || !S.ctx) return null;
        var an = S.ctx.createAnalyser();
        an.fftSize = 2048;
        S.chain.master.connect(an);
        return an;
      },
      rms: function (an) {
        var buf = new Float32Array(an.fftSize);
        an.getFloatTimeDomainData(buf);
        var sum = 0;
        for (var i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        return Math.sqrt(sum / buf.length);
      },
      render: function (overrides) {
        var p = readParams();
        Object.keys(overrides || {}).forEach(function (k) { p[k] = overrides[k]; });
        var dur = Math.min(S.buffer.duration / p.speed, 6);
        var off = new OfflineAudioContext(2, Math.ceil(dur * 44100), 44100);
        return off.audioWorklet.addModule('pitch-worklet.js').then(function () {
          var chain = buildChain(off, p);
          var src = off.createBufferSource();
          src.buffer = S.buffer;
          src.playbackRate.value = p.speed;
          src.connect(chain.input);
          src.start(0);
          return off.startRendering();
        }).then(function (buf) {
          var d = buf.getChannelData(0);
          var sum = 0, peak = 0, zc = 0;
          for (var i = 0; i < d.length; i++) {
            sum += d[i] * d[i];
            var a = d[i] < 0 ? -d[i] : d[i];
            if (a > peak) peak = a;
            if (i && ((d[i - 1] < 0) !== (d[i] < 0))) zc++;
          }
          return {
            rms: Math.sqrt(sum / d.length),
            peak: peak,
            zcr: zc / (d.length / 44100),
            seconds: d.length / 44100
          };
        });
      }
    };
  }
})();
