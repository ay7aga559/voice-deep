/* Phase-vocoder pitch shifter.
   STFT with Hann analysis + synthesis windows, 88% overlap (N=2048, hop 256),
   magnitude remapped to the shifted bin and phases accumulated at the shifted
   rate, with true overlap-add at the window's COLA gain.
   ratio 1 = unchanged, 2 = one octave up, 0.5 = one octave down. */

function fft(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 1 : -1) * 2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < half; j++) {
        const ur = re[i + j], ui = im[i + j];
        const xr = re[i + j + half], xi = im[i + j + half];
        const vr = xr * cr - xi * ci;
        const vi = xr * ci + xi * cr;
        re[i + j] = ur + vr; im[i + j] = ui + vi;
        re[i + j + half] = ur - vr; im[i + j + half] = ui - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

function princarg(d) {
  return d - 2 * Math.PI * Math.round(d / (2 * Math.PI));
}

class PhaseVocoderProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'ratio', defaultValue: 1, minValue: 0.25, maxValue: 4, automationRate: 'k-rate' }];
  }

  constructor() {
    super();
    this.N = 2048;
    this.H = 256;
    this.half = this.N >> 1;
    this.win = new Float32Array(this.N);
    for (let i = 0; i < this.N; i++) this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / this.N);
    this.omega = new Float32Array(this.half + 1);
    for (let k = 0; k <= this.half; k++) this.omega[k] = (2 * Math.PI * k) / this.N;

    // overlap-add gain of the squared window at this hop, measured once
    let sum = 0;
    for (let i = 0; i < this.H; i++) {
      let acc = 0;
      for (let p = i; p < this.N; p += this.H) acc += this.win[p] * this.win[p];
      sum += acc;
    }
    this.gain = this.H / sum;

    this.inL = new Float32Array(this.N);
    this.inR = new Float32Array(this.N);
    this.fill = 0;

    this.ch = [this.newChannel(), this.newChannel()];

    this.emitL = new Float32Array(this.H);
    this.emitR = new Float32Array(this.H);

    this.outL = new Float32Array(8192);
    this.outR = new Float32Array(8192);
    this.readPos = 0;
    this.writePos = 0;
    this.count = 0;
  }

  newChannel() {
    return {
      prev: new Float32Array(this.half + 1),
      synPhase: new Float32Array(this.half + 1),
      synMag: new Float32Array(this.half + 1),
      synFreq: new Float32Array(this.half + 1),
      re: new Float32Array(this.N),
      im: new Float32Array(this.N),
      ola: new Float32Array(this.N),
      started: false
    };
  }

  pushFrame(ratio) {
    const N = this.N, H = this.H, half = this.half;
    for (let c = 0; c < 2; c++) {
      const st = this.ch[c];
      const src = c === 0 ? this.inL : this.inR;
      for (let i = 0; i < N; i++) { st.re[i] = src[i] * this.win[i]; st.im[i] = 0; }
      fft(st.re, st.im, false);

      st.synMag.fill(0);
      st.synFreq.fill(0);

      for (let k = 0; k <= half; k++) {
        const re = st.re[k], im = st.im[k];
        const mag = Math.sqrt(re * re + im * im);
        const ph = Math.atan2(im, re);
        let advance;
        if (!st.started) {
          advance = this.omega[k] * H;
        } else {
          advance = this.omega[k] * H + princarg(ph - st.prev[k] - this.omega[k] * H);
        }
        st.prev[k] = ph;
        const target = (advance / H) * ratio;
        const kt = k * ratio;
        const k0 = Math.floor(kt);
        if (k0 > half) continue;
        const frac = kt - k0;
        st.synMag[k0] += mag * (1 - frac);
        st.synFreq[k0] = target;
        if (k0 + 1 <= half && frac > 0) {
          st.synMag[k0 + 1] += mag * frac;
          st.synFreq[k0 + 1] = target;
        }
      }

      for (let k = 0; k <= half; k++) {
        if (!st.started) {
          st.synPhase[k] = st.prev[k];
        } else {
          st.synPhase[k] = princarg(st.synPhase[k] + st.synFreq[k] * H);
        }
        st.re[k] = st.synMag[k] * Math.cos(st.synPhase[k]);
        st.im[k] = st.synMag[k] * Math.sin(st.synPhase[k]);
        if (k > 0 && k < half) {
          st.re[N - k] = st.re[k];
          st.im[N - k] = -st.im[k];
        }
      }
      st.started = true;
      st.re[half] = st.synMag[half] * Math.cos(st.synPhase[half]);
      st.im[half] = 0;
      st.im[0] = 0;

      fft(st.re, st.im, true);

      for (let i = 0; i < N; i++) st.ola[i] += st.re[i] * this.win[i];

      const emit = c === 0 ? this.emitL : this.emitR;
      for (let i = 0; i < H; i++) emit[i] = st.ola[i] * this.gain;
      st.ola.copyWithin(0, H);
      st.ola.fill(0, N - H);
    }

    for (let i = 0; i < H; i++) {
      const p = (this.writePos + i) % this.outL.length;
      this.outL[p] = this.emitL[i];
      this.outR[p] = this.emitR[i];
    }
    this.writePos = (this.writePos + H) % this.outL.length;
    this.count = Math.min(this.count + H, this.outL.length);
  }

  process(inputs, outputs, params) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || !output.length) return true;
    const ratio = params.ratio[0];
    const n = output[0].length;
    const inL = input && input[0] ? input[0] : null;
    const inR = input && input[1] ? input[1] : inL;

    for (let i = 0; i < n; i++) {
      this.inL[this.fill] = inL ? inL[i] : 0;
      this.inR[this.fill] = inR ? inR[i] : 0;
      this.fill++;
      if (this.fill >= this.N) {
        this.pushFrame(ratio);
        this.inL.copyWithin(0, this.H);
        this.inR.copyWithin(0, this.H);
        this.fill = this.N - this.H;
      }
    }

    for (let i = 0; i < n; i++) {
      let l = 0, r = 0;
      if (this.count > 0) {
        l = this.outL[this.readPos];
        r = this.outR[this.readPos];
        this.readPos = (this.readPos + 1) % this.outL.length;
        this.count--;
      }
      if (output[0]) output[0][i] = l;
      if (output[1]) output[1][i] = r;
    }
    return true;
  }
}

registerProcessor('pitch-shift', PhaseVocoderProcessor);
