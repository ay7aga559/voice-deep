/* صوت أعمق — محرك استماع مباشر بـ Web Audio، والتصدير بيعدّي نفس الجراف. */
(function () {
  'use strict';

  var CORE_BASES = [
    'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/umd/',
    'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd/'
  ];
  var CACHE_NAME = 'voice-deep-core-0.12.6';
  var ENGINE_START_TIMEOUT = 45000;
  var AAC_CODEC = 'mp4a.40.2';
  var CORE_EXPECTED = 32129114;
  var AAC_BITRATE = 128000;
  var MAX_BYTES = 80 * 1024 * 1024;

  function $(id) { return document.getElementById(id); }

  var el = {
    drop: $('drop'), file: $('file'), fileinfo: $('fileinfo'), fname: $('fname'), fmeta: $('fmeta'),
    change: $('change'), playcard: $('playcard'), play: $('play'), bar: $('bar'), time: $('time'),
    ctlcard: $('ctlcard'), fxcard: $('fxcard'), expcard: $('expcard'),
    pitch: $('pitch'), pitchv: $('pitchv'), speed: $('speed'), speedv: $('speedv'),
    bass: $('bass'), bassv: $('bassv'), highpass: $('highpass'), highpassv: $('highpassv'), presence: $('presence'), presencev: $('presencev'),
    treble: $('treble'), treblev: $('treblev'),
    reverb: $('reverb'), reverbv: $('reverbv'), echo: $('echo'), echov: $('echov'),
    width: $('width'), widthv: $('widthv'), drive: $('drive'), drivev: $('drivev'), comp: $('comp'), compv: $('compv'),
    annbtn: $('annbtn'), reset: $('reset'),
    exportBtn: $('export'), retry: $('retry'), prog: $('prog'), pbar: $('pbar'), ptext: $('ptext'), err: $('err'), dl: $('dl')
  };

  var DEFAULTS = { pitch: 0, speed: 1, bass: 0, highpass: 0, presence: 0, treble: 0, reverb: 0, echo: 0, width: 1, drive: 0, comp: 0 };

  var S = {
    ctx: null, buffer: null, chain: null, src: null, playing: false, startedAt: 0, raf: 0,
    announcer: false, ff: null, engine: null, coreBase: CORE_BASES[0], outUrl: null, busy: false, ffLoad: null, path: null,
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
    el.pbar.classList.remove('indet');
    el.pbar.style.width = Math.round(Math.max(0, Math.min(1, ratio)) * 100) + '%';
    if (text) el.ptext.textContent = text;
  }

  /* no invented percentage: a moving stripe says "working", the words say what */
  function setIndeterminate(text) {
    el.prog.hidden = false;
    el.pbar.classList.add('indet');
    el.pbar.style.width = '100%';
    if (text) el.ptext.textContent = text;
  }

  function setStageText(text) { el.ptext.textContent = text; }

  function readParams() {
    return {
      pitch: parseFloat(el.pitch.value),
      speed: parseFloat(el.speed.value),
      bass: parseFloat(el.bass.value),
      highpass: parseFloat(el.highpass.value),
      presence: parseFloat(el.presence.value),
      treble: parseFloat(el.treble.value),
      reverb: parseFloat(el.reverb.value),
      echo: parseFloat(el.echo.value),
      width: parseFloat(el.width.value),
      drive: parseFloat(el.drive.value),
      comp: parseFloat(el.comp.value),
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

    var comp = ctx.createDynamicsCompressor();
    var compGain = ctx.createGain();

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

    merger.connect(comp);
    comp.connect(compGain);
    compGain.connect(master);
    master.connect(limiter);
    limiter.connect(safety);
    safety.connect(ctx.destination);

    conv.buffer = makeIR(ctx, 2.6, 2.4);

    var chain = {
      input: pitch, pitch: pitch, hp: hp, bass: bass, pres: pres, treble: treble, lp: lp,
      shaper: shaper, delay: delay, fb: fb, echoWet: echoWet, revWet: revWet,
      sideW: sideW, comp: comp, compGain: compGain, master: master, limiter: limiter, safety: safety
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
    // 0 = off (the old inaudible 20Hz floor); announcer keeps its stronger cut
    n.hp.frequency.value = p.announcer ? Math.max(450, p.highpass || 0) : (p.highpass > 0 ? p.highpass : 20);
    // one strength knob: deeper threshold + higher ratio + makeup gain; 0 is transparent
    var cs = Math.max(0, Math.min(1, p.comp || 0));
    n.comp.threshold.value = -24 * cs;
    n.comp.knee.value = 20;
    n.comp.ratio.value = 1 + 7 * cs;
    n.comp.attack.value = 0.005;
    n.comp.release.value = 0.2;
    n.compGain.gain.value = 1 + 0.9 * cs;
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

  /* ---------- export: same graph, offline render, AAC via WebCodecs ---------- */

  function encodeWavAsync(buffer, onProgress) {
    var ch = buffer.numberOfChannels;
    var len = buffer.length;
    var sr = buffer.sampleRate;
    var frames = len * ch;
    var view = new DataView(new ArrayBuffer(44 + frames * 2));
    function str(off, s) { for (var i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); }
    str(0, 'RIFF'); view.setUint32(4, 36 + frames * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, ch, true); view.setUint32(24, sr, true);
    view.setUint32(28, sr * ch * 2, true); view.setUint16(32, ch * 2, true); view.setUint16(34, 16, true);
    str(36, 'data'); view.setUint32(40, frames * 2, true);
    var chans = [];
    for (var c = 0; c < ch; c++) chans.push(buffer.getChannelData(c));
    var CHUNK = 32768;
    var i = 0;
    var off = 44;
    return new Promise(function (resolve) {
      function step() {
        var end = Math.min(len, i + CHUNK);
        for (; i < end; i++) {
          for (var c2 = 0; c2 < ch; c2++) {
            var s = chans[c2][i];
            if (s > 1) s = 1; else if (s < -1) s = -1;
            view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
            off += 2;
          }
        }
        if (onProgress) onProgress(i / len);
        if (i < len) setTimeout(step, 0);
        else resolve(new Uint8Array(view.buffer));
      }
      step();
    });
  }

  /* WebCodecs path: no network at all, AAC encoded by the browser */
  function aacSupported() {
    if (typeof AudioEncoder === 'undefined' || !AudioEncoder.isConfigSupported) return Promise.resolve(false);
    var cfg = { codec: AAC_CODEC, sampleRate: 44100, numberOfChannels: 2, bitrate: AAC_BITRATE };
    return AudioEncoder.isConfigSupported(cfg).then(function (r) {
      return !!(r && r.supported);
    }).catch(function () { return false; });
  }

  function encodeWithWebCodecs(buffer, onStage) {
    return import('./mp4muxer.js?v=5').then(function (mod) {
      var target = new mod.ArrayBufferTarget();
      var muxer = new mod.Muxer({
        target: target,
        audio: { codec: 'aac', sampleRate: buffer.sampleRate, numberOfChannels: buffer.numberOfChannels },
        fastStart: 'in-memory'
      });
      var boom = null;
      var enc = new AudioEncoder({
        output: function (chunk, meta) { muxer.addAudioChunk(chunk, meta); },
        error: function (e) { boom = e; }
      });
      enc.configure({
        codec: AAC_CODEC,
        sampleRate: buffer.sampleRate,
        numberOfChannels: buffer.numberOfChannels,
        bitrate: AAC_BITRATE
      });
      var ch = buffer.numberOfChannels;
      var len = buffer.length;
      var sr = buffer.sampleRate;
      var chans = [];
      for (var c = 0; c < ch; c++) chans.push(buffer.getChannelData(c));
      var BLOCK = 4096;
      var i = 0;
      function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
      function step() {
        if (boom) throw boom;
        var n = Math.min(BLOCK, len - i);
        if (n > 0) {
          var data = new Float32Array(n * ch);
          for (var c2 = 0; c2 < ch; c2++) data.set(chans[c2].subarray(i, i + n), c2 * n);
          var ad = new AudioData({
            format: 'f32-planar',
            sampleRate: sr,
            numberOfFrames: n,
            numberOfChannels: ch,
            timestamp: Math.round(i / sr * 1e6),
            data: data
          });
          enc.encode(ad);
          ad.close();
          i += n;
        }
        if (onStage) onStage(i / len);
        if (i >= len) return Promise.resolve();
        if (enc.encodeQueueSize > 24) return wait(8).then(step);
        return wait(0).then(step);
      }
      return step().then(function () {
        return enc.flush();
      }).then(function () {
        if (boom) throw boom;
        enc.close();
        muxer.finalize();
        return new Blob([target.buffer], { type: 'audio/mp4' });
      });
    });
  }

  /* fetch with real byte progress, a stall watchdog and a hard cap so it can never hang */
  function fetchWithProgress(url, onBytes, opt) {
    opt = opt || {};
    var stallMs = opt.stallMs || 20000;
    var totalMs = opt.totalMs || 240000;
    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var stallTimer = 0;
    var totalTimer = 0;
    function clear() { clearTimeout(stallTimer); clearTimeout(totalTimer); }
    function arm() { clearTimeout(stallTimer); stallTimer = setTimeout(function () { if (ctrl) ctrl.abort(); }, stallMs); }
    totalTimer = setTimeout(function () { if (ctrl) ctrl.abort(); }, totalMs);
    arm();
    return fetch(url, ctrl ? { signal: ctrl.signal } : undefined).then(function (res) {
      if (!res.ok) throw new Error('http-' + res.status);
      var total = Number(res.headers.get('content-length')) || 0;
      if (!res.body || !total) {
        return res.arrayBuffer().then(function (b) {
          clear();
          if (onBytes) onBytes(b.byteLength, b.byteLength);
          return b;
        });
      }
      var reader = res.body.getReader();
      var chunks = [];
      var got = 0;
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) {
            clear();
            var all = new Uint8Array(got);
            var pos = 0;
            chunks.forEach(function (c) { all.set(c, pos); pos += c.length; });
            return all.buffer;
          }
          chunks.push(r.value);
          got += r.value.length;
          arm();
          if (onBytes) onBytes(got, total);
          return pump();
        });
      }
      return pump();
    }).catch(function (e) {
      clear();
      if (e && (e.name === 'AbortError' || e.name === 'TimeoutError')) throw new Error('stalled');
      throw e;
    });
  }

  function getCoreBlob(onBytes) {
    function fromCache() {
      try {
        return caches.open(CACHE_NAME).then(function (c) { return c.match('core.wasm'); })
          .catch(function () { return null; });
      } catch (e) { return Promise.resolve(null); }
    }
    return fromCache().then(function (hit) {
      if (hit) {
        return hit.blob().then(function (b) {
          if (onBytes) onBytes(b.size, b.size, true);
          return b;
        });
      }
      var i = 0;
      function tryBase() {
        if (i >= CORE_BASES.length) throw new Error('core-unreachable');
        var base = CORE_BASES[i++];
        return fetchWithProgress(base + 'ffmpeg-core.wasm', onBytes, { stallMs: 20000, totalMs: 240000 })
          .then(function (buf) {
            S.coreBase = base;
            var blob = new Blob([buf]);
            try {
              caches.open(CACHE_NAME).then(function (c) { c.put('core.wasm', new Response(blob)); }).catch(function () {});
            } catch (e) {}
            return blob;
          })
          .catch(function (e) {
            if (e && e.message === 'stalled') throw e;
            return tryBase();
          });
      }
      return tryBase();
    });
  }

  function loadFfmpegScript() {
    if (typeof FFmpegWASM !== 'undefined' && FFmpegWASM.FFmpeg) return Promise.resolve();
    if (S.ffLoad) return S.ffLoad;
    S.ffLoad = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'ffmpeg.js?v=5';
      s.async = true;
      var to = setTimeout(function () { reject(new Error('core-unreachable')); }, 20000);
      s.onload = function () { clearTimeout(to); resolve(); };
      s.onerror = function () { clearTimeout(to); reject(new Error('core-unreachable')); };
      document.head.appendChild(s);
    });
    S.ffLoad.catch(function () { S.ffLoad = null; });
    return S.ffLoad;
  }

  function ensureEngine(onStage) {
    if (S.engine) return S.engine;
    S.engine = loadFfmpegScript().then(function () {
      if (typeof FFmpegWASM === 'undefined' || !FFmpegWASM.FFmpeg) throw new Error('engine-missing');
      return getCoreBlob(function (got, total, cached) {
        if (cached) { onStage('المحرك متخزن على تليفونك ✓', 1); return; }
        var denom = Math.max(total || 0, CORE_EXPECTED);
        var ratio = Math.min(0.99, got / denom);
        onStage('بنزّل محرك التصدير ' + (got / 1048576).toFixed(1) + ' ميجا من ' + (denom / 1048576).toFixed(1) + ' (' + Math.round(ratio * 100) + '%)', ratio);
      });
    }).then(function (blob) {
      onStage('بنشغّل المحرك…', 1);
      var wasmUrl = URL.createObjectURL(blob);
      var ff = new FFmpegWASM.FFmpeg();
      return Promise.race([
        ff.load({ coreURL: S.coreBase + 'ffmpeg-core.js', wasmURL: wasmUrl }),
        new Promise(function (_, rej) {
          setTimeout(function () { rej(new Error('engine-timeout')); }, ENGINE_START_TIMEOUT);
        })
      ]).then(function () {
        S.ff = ff;
        return ff;
      });
    });
    S.engine.catch(function () { S.engine = null; });
    return S.engine;
  }

  function encodeWithCore(wavBytes, onStage) {
    return ensureEngine(onStage).then(function (ff) {
      onStage('بنحوّل لـ m4a…', 0.9);
      if (ff.on) {
        try {
          ff.on('progress', function (e) {
            var pr = e && typeof e.progress === 'number' ? Math.max(0, Math.min(1, e.progress)) : 0;
            onStage('بنحوّل لـ m4a… ' + Math.round(pr * 100) + '%', 0.9 + pr * 0.08);
          });
        } catch (e) {}
      }
      return ff.writeFile('in.wav', wavBytes).then(function () {
        return ff.exec(['-hide_banner', '-y', '-i', 'in.wav', '-c:a', 'aac', '-b:a', '128k', 'out.m4a']);
      }).then(function (code) {
        if (code !== 0) throw new Error('ffmpeg-exit-' + code);
        return ff.readFile('out.m4a');
      }).then(function (data) {
        return ff.deleteFile('in.wav').catch(function () {}).then(function () {
          return ff.deleteFile('out.m4a').catch(function () {});
        }).then(function () {
          return new Blob([data], { type: 'audio/mp4' });
        });
      });
    });
  }

  function renderOffline(p) {
    var dur = S.buffer.duration / p.speed;
    var off = new OfflineAudioContext(2, Math.max(1, Math.ceil(dur * 44100)), 44100);
    return off.audioWorklet.addModule('pitch-worklet.js?v=5').then(function () {
      var chain = buildChain(off, p);
      var src = off.createBufferSource();
      src.buffer = S.buffer;
      src.playbackRate.value = p.speed;
      src.connect(chain.input);
      src.start(0);
      return off.startRendering();
    });
  }

  function saveBlob(blob, name) {
    if (S.outUrl) { try { URL.revokeObjectURL(S.outUrl); } catch (e) {} }
    S.outUrl = URL.createObjectURL(blob);
    el.dl.href = S.outUrl;
    el.dl.download = name;
    el.dl.hidden = false;
    try {
      var a = document.createElement('a');
      a.href = S.outUrl;
      a.download = name;
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { a.remove(); }, 1000);
    } catch (e) {}
  }

  function failMessage(code) {
    if (code === 'stalled') return 'تنزيل محرك التصدير وقف في النص (الشبكة بطيئة أو قاطعة). جرّب تاني.';
    if (code === 'engine-timeout') return 'محرك التصدير مش راضي يشتغل على المتصفح ده. جرّب تاني، ولو فضل جرّب متصفح تاني.';
    if (code === 'core-unreachable') return 'مش قادرين نوصل لمحرك التصدير دلوقتي. جرّب تاني بعد شوية.';
    if (code === 'engine-missing') return 'سكربت المحرك مش محمّل. جرّب تاني.';
    if (code === 'encode-unsupported') return 'المتصفح ده مش بيدعم ترميز الصوت، ومحرك التصدير مشتغلش. جرّب تاني.';
    if (code.indexOf('ffmpeg-exit') === 0) return 'التحويل لـ m4a فشل (' + code + '). جرّب تاني.';
    if (code.indexOf('http-') === 0) return 'سيرفر المحرك رجّع خطأ (' + code + '). جرّب تاني.';
    return 'التنزيل مش نجح. جرّب تاني.';
  }

  function doExport() {
    if (S.busy || !S.buffer) return Promise.resolve(null);
    var p = readParams();
    var dur = S.buffer.duration / p.speed;
    var t0 = performance.now();
    var marks = {};
    S.busy = true;
    hideErr();
    el.retry.hidden = true;
    el.dl.hidden = true;
    el.exportBtn.disabled = true;
    el.exportBtn.textContent = 'بيتصدّر…';
    setIndeterminate('بنجهّز الميكس…');
    var slowTimer = setTimeout(function () {
      setStageText('بنعمل الميكس… بياخد وقت أطول من المتوقع، سيب الصفحة مفتوحة');
    }, 12000);
    function stopFake() { clearTimeout(slowTimer); }
    function stage(ratio, text) { setProgress(ratio, text); }

    return renderOffline(p).then(function (rendered) {
      stopFake();
      marks.renderMs = Math.round(performance.now() - t0);
      function corePath() {
        stage(0.55, 'بنجهّز محرك التصدير…');
        return encodeWavAsync(rendered).then(function (wav) {
          marks.wavMs = Math.round(performance.now() - t0);
          return encodeWithCore(wav, function (text, ratio) {
            stage(0.55 + Math.min(0.4, (ratio || 0) * 0.4), text);
          });
        }).then(function (blob) {
          marks.encodeMs = Math.round(performance.now() - t0 - (marks.renderMs || 0));
          return blob;
        });
      }
      return aacSupported().then(function (ok) {
        S.path = ok ? 'webcodecs' : 'core';
        if (!ok) return corePath();
        stage(0.55, 'بنرمّز الصوت…');
        var tEnc = performance.now();
        return encodeWithWebCodecs(rendered, function (r) {
          stage(0.55 + r * 0.4, 'بنرمّز الصوت… ' + Math.round(r * 100) + '%');
        }).then(function (blob) {
          marks.encodeMs = Math.round(performance.now() - tEnc);
          return blob;
        }).catch(function (e) {
          console.warn('WebCodecs encode failed, falling back to the core:', e);
          S.path = 'core-fallback';
          return corePath();
        });
      });
    }).then(function (blob) {
      saveBlob(blob, 'voice-deep.m4a');
      marks.totalMs = Math.round(performance.now() - t0);
      stage(1, 'خلصنا ✓ ' + mb(blob.size) + ' · ' + fmt(dur));
      return { ok: true, path: S.path, bytes: blob.size, duration: dur, ms: marks };
    }).catch(function (e) {
      stopFake();
      console.error(e);
      var code = (e && e.message) ? String(e.message) : 'unknown';
      el.prog.hidden = true;
      showErr(failMessage(code));
      el.retry.hidden = false;
      return { ok: false, path: S.path, error: code };
    }).then(function (out) {
      stopFake();
      S.busy = false;
      el.exportBtn.disabled = false;
      el.exportBtn.textContent = 'نزّل m4a';
      return out;
    });
  }

  /* ---------- wiring ---------- */

  function label() {
    el.pitchv.textContent = (parseFloat(el.pitch.value) > 0 ? '+' : '') + el.pitch.value;
    el.speedv.textContent = parseFloat(el.speed.value).toFixed(2) + '×';
    el.bassv.textContent = el.bass.value;
    el.highpassv.textContent = parseFloat(el.highpass.value) > 0 ? el.highpass.value + 'Hz' : 'مقفول';
    el.presencev.textContent = el.presence.value;
    el.treblev.textContent = el.treble.value;
    el.reverbv.textContent = Math.round(parseFloat(el.reverb.value) * 100) + '%';
    el.echov.textContent = Math.round(parseFloat(el.echo.value) * 100) + '%';
    el.widthv.textContent = parseFloat(el.width.value).toFixed(1);
    el.drivev.textContent = Math.round(parseFloat(el.drive.value) * 100) + '%';
    el.compv.textContent = Math.round(parseFloat(el.comp.value) * 100) + '%';
  }

  ['pitch', 'speed', 'bass', 'highpass', 'presence', 'treble', 'reverb', 'echo', 'width', 'drive', 'comp'].forEach(function (k) {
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

  el.exportBtn.addEventListener('click', function () { doExport(); });
  el.retry.addEventListener('click', function () { doExport(); });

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
      exportM4a: function () { return doExport(); },
      aacSupported: aacSupported,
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
