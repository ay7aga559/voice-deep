/* صوت أعمق — كل المعالجة جوه المتصفح بمحرك ffmpeg.wasm (single-threaded). */
(function () {
  'use strict';

  var CORE_BASES = [
    'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/umd/',
    'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd/'
  ];
  var CACHE_NAME = 'voice-deep-core-0.12.6';
  var MAX_BYTES = 80 * 1024 * 1024;

  var HINTS = {
    '-2': 'خفيف: أعمق شوية بس، وأقرب لصوتك الأصلي.',
    '-3': '<bdi dir="ltr">−3</bdi> هو العمق اللي عجبك: أعمق من صوتك من غير ما يبان معالج.',
    '-5': 'عميق: أعمق بكتير، بس ممكن يبان معالج شوية.'
  };

  function $(id) { return document.getElementById(id); }

  var el = {
    drop: $('drop'), input: $('file'), info: $('fileinfo'), fname: $('fname'), fmeta: $('fmeta'),
    change: $('change'), depths: $('depths'), dhint: $('dhint'), go: $('go'),
    dropimg: $('dropimg'), imginput: $('img'), imginfo: $('imginfo'), imgthumb: $('imgthumb'),
    imgname: $('imgname'), imgchange: $('imgchange'), vplayer: $('vplayer'),
    prog: $('prog'), bar: $('bar'), ptext: $('ptext'), err: $('err'),
    res: $('res'), player: $('player'), dur: $('dur'), dl: $('dl')
  };

  var S = {
    file: null, depth: -3, ff: null, coreBase: CORE_BASES[0], engine: null,
    inDur: 0, probed: 0, probing: false, phase: '', outUrl: null, busy: false,
    image: null, imgUrl: null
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
      return ff.load({ coreURL: S.coreBase + 'ffmpeg-core.js', wasmURL: wasmUrl }).then(function () {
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

  function buildFilters(depth, dur) {
    var r = Math.pow(2, depth / 12);
    var rate = Math.round(44100 * r);
    var tempo = (44100 / rate).toFixed(6);
    var parts = [
      'asetrate=' + rate,
      'aresample=44100',
      'atempo=' + tempo,
      'highpass=f=80',
      'loudnorm=I=-16:TP=-1.5:LRA=11',
      'aresample=44100'
    ];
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

  /* ---------- image ---------- */

  function onPickImage(file) {
    if (!file) return;
    if (!/^image\//.test(file.type)) {
      showErr('الملف ده مش صورة. اختار صورة jpg أو png.');
      return;
    }
    hideErr();
    if (S.imgUrl) { try { URL.revokeObjectURL(S.imgUrl); } catch (e) {} }
    S.image = file;
    S.imgUrl = URL.createObjectURL(file);
    el.imgthumb.src = S.imgUrl;
    el.imgname.textContent = file.name;
    el.imginfo.hidden = false;
    el.dropimg.hidden = true;
    el.res.hidden = true;
  }

  function resetImage() {
    if (S.imgUrl) { try { URL.revokeObjectURL(S.imgUrl); } catch (e) {} }
    S.image = null;
    S.imgUrl = null;
    el.imginput.value = '';
    el.imginfo.hidden = true;
    el.dropimg.hidden = false;
    el.res.hidden = true;
  }

  /* ---------- video ---------- */

  function pickMime() {
    var cands = [
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4;codecs=avc1.4D401E,mp4a.40.2',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm'
    ];
    if (!window.MediaRecorder) return '';
    for (var i = 0; i < cands.length; i++) {
      try { if (MediaRecorder.isTypeSupported(cands[i])) return cands[i]; } catch (e) {}
    }
    return '';
  }

  function loadImage(url) {
    return new Promise(function (res, rej) {
      var im = new Image();
      im.onload = function () { res(im); };
      im.onerror = function () { rej(new Error('صورة مش مقروءة')); };
      im.src = url;
    });
  }

  function makeVideo(audioBlob, imageFile) {
    if (!window.MediaRecorder) return Promise.reject(new Error('no recorder'));
    var mime = pickMime();
    if (!mime) return Promise.reject(new Error('no mime'));
    var W = 720, H = 1280;
    var canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    var g = canvas.getContext('2d');
    var imgUrl = URL.createObjectURL(imageFile);
    var AC = window.AudioContext || window.webkitAudioContext;

    return Promise.all([loadImage(imgUrl), audioBlob.arrayBuffer()]).then(function (r) {
      var img = r[0];
      var ctx = new AC();
      return ctx.decodeAudioData(r[1]).then(function (abuf) {
        var dur = abuf.duration || 1;
        var fit = Math.max(W / img.width, H / img.height);

        function draw(t) {
          var p = Math.max(0, Math.min(1, t / dur));
          var zoom = 1.02 + 0.20 * p;
          var sway = Math.sin(t * 0.8) * 0.016;
          var bob = Math.sin(t * 0.6 + 1.1) * 0.018 * H;
          var s = fit * zoom;
          g.fillStyle = '#000';
          g.fillRect(0, 0, W, H);
          g.save();
          var panx = Math.sin(t * 0.35 + 0.6) * 0.02 * W;
          g.translate(W / 2 + panx, H / 2 + bob);
          g.rotate(sway);
          g.drawImage(img, -img.width * s / 2, -img.height * s / 2, img.width * s, img.height * s);
          g.restore();

          var sweep = (t * 0.13) % 1;
          var x = (sweep * 1.8 - 0.4) * W;
          var grad = g.createLinearGradient(x - 220, 0, x + 220, H);
          grad.addColorStop(0, 'rgba(255,255,255,0)');
          grad.addColorStop(0.5, 'rgba(255,255,255,0.06)');
          grad.addColorStop(1, 'rgba(255,255,255,0)');
          g.fillStyle = grad;
          g.fillRect(0, 0, W, H);

          var vg = g.createRadialGradient(W / 2, H / 2, H * 0.25, W / 2, H / 2, H * 0.72);
          vg.addColorStop(0, 'rgba(0,0,0,0)');
          vg.addColorStop(1, 'rgba(0,0,0,0.32)');
          g.fillStyle = vg;
          g.fillRect(0, 0, W, H);
        }

        draw(0);

        var stream = canvas.captureStream(30);
        var dest = ctx.createMediaStreamDestination();
        var src = ctx.createBufferSource();
        src.buffer = abuf;
        src.connect(dest);
        src.connect(ctx.destination);
        dest.stream.getAudioTracks().forEach(function (tr) { stream.addTrack(tr); });

        var chunks = [];
        var rec = new MediaRecorder(stream, {
          mimeType: mime,
          videoBitsPerSecond: 2500000,
          audioBitsPerSecond: 128000
        });
        rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };

        return new Promise(function (resolve) {
          rec.onstop = function () {
            try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
            try { ctx.close(); } catch (e) {}
            resolve(new Blob(chunks, { type: mime.split(';')[0] }));
          };
          if (ctx.state === 'suspended') { try { ctx.resume(); } catch (e) {} }
          rec.start(500);
          var t0 = ctx.currentTime;
          src.start();
          (function loop() {
            var t = ctx.currentTime - t0;
            if (t >= dur + 0.06) { if (rec.state !== 'inactive') rec.stop(); return; }
            draw(Math.min(t, dur));
            var p = Math.min(1, t / dur);
            setProgress(0.55 + p * 0.42, 'بنعمل الفيديو… ' + Math.round(p * 100) + '% · التصدير بياخد وقت قد طول التسجيل، سيب الشاشة مفتوحة');
            requestAnimationFrame(loop);
          })();
        }).then(function (blob) {
          try { URL.revokeObjectURL(imgUrl); } catch (e) {}
          return { blob: blob, dur: dur, ext: mime.indexOf('mp4') >= 0 ? 'mp4' : 'webm' };
        });
      });
    });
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
          '-filter:a', buildFilters(S.depth, dur),
          '-ar', '44100',
          '-c:a', 'pcm_s16le',
          outName
        ]).then(function (code) {
          if (code !== 0) throw new Error('ffmpeg exit ' + code);
          return ff.readFile(outName);
        });
      }).then(function (out) {
        if (!out || !out.length) throw new Error('ملف فاضي');
        var blob = new Blob([out], { type: 'audio/wav' });
        if (S.outUrl) { try { URL.revokeObjectURL(S.outUrl); } catch (e) {} }
        S.outUrl = URL.createObjectURL(blob);
        if (!S.image) {
          el.player.src = S.outUrl;
          el.player.hidden = false;
          el.vplayer.hidden = true;
          el.vplayer.removeAttribute('src');
          el.dl.href = S.outUrl;
          el.dl.download = baseName(file.name) + '-أعمق.wav';
          return mediaDuration(S.outUrl).then(function (outDur) {
            showResult(S.inDur, outDur, blob.size, 'wav');
          });
        }
        setProgress(0.55, 'بنعمل الفيديو…');
        return makeVideo(blob, S.image).then(function (vid) {
          var vurl = URL.createObjectURL(vid.blob);
          el.vplayer.src = vurl;
          el.vplayer.hidden = false;
          el.player.hidden = true;
          el.player.removeAttribute('src');
          el.dl.href = vurl;
          el.dl.download = baseName(file.name) + '-أعمق.' + vid.ext;
          showResult(S.inDur, vid.dur, vid.blob.size, vid.ext);
        });
      }).then(function () {
        return ff.deleteFile(inName).catch(function () {});
      }).then(function () {
        return ff.deleteFile(outName).catch(function () {});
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
      showErr('مش قادرين نقرا الملف ده أو نعالجه. اتأكد إنه ملف صوتي سليم (mp3 · m4a · wav · ogg)، ولو التسجيل طويل جرّب حتة أقصر.');
    });
  }

  function showResult(inDur, outDur, size, kind) {
    var same = inDur > 0.2 && outDur > 0.2 && Math.abs(inDur - outDur) <= 0.15;
    el.dur.textContent = '';

    var line1 = document.createElement('span');
    var label = document.createElement('span');
    label.textContent = same ? 'الطول زي الأصل: ' : 'الطول: ';
    var times = document.createElement('bdi');
    times.setAttribute('dir', 'ltr');
    times.textContent = same ? fmt(inDur) : fmt(inDur) + ' → ' + fmt(outDur);
    line1.appendChild(label);
    line1.appendChild(times);
    if (same) {
      var ok = document.createElement('span');
      ok.className = 'same';
      ok.textContent = ' ✓';
      line1.appendChild(ok);
    }

    var line2 = document.createElement('span');
    line2.className = 'dursize';
    var kindTxt = kind === 'wav' ? 'صوت wav' : (kind === 'mp4' ? 'فيديو mp4 · 720×1280' : 'فيديو ' + kind + ' · 720×1280');
    line2.textContent = kindTxt + ' · الحجم ' + mb(size);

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

  el.imginput.addEventListener('change', function () {
    if (el.imginput.files && el.imginput.files[0]) onPickImage(el.imginput.files[0]);
  });

  el.imgchange.addEventListener('click', function (ev) {
    ev.preventDefault();
    resetImage();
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
