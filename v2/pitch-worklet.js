/* Granular pitch shifter: two Hann-windowed grains, half a grain apart.
   ratio 1 = no change, 2 = one octave up, 0.5 = one octave down. */
class PitchShiftProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'ratio', defaultValue: 1, minValue: 0.25, maxValue: 4, automationRate: 'k-rate' }];
  }

  constructor() {
    super();
    this.grain = Math.max(256, Math.round(sampleRate * 0.09));
    this.size = this.grain * 4;
    this.buf = [new Float32Array(this.size), new Float32Array(this.size)];
    this.w = 0;
    this.phase = 0;
  }

  read(buf, pos) {
    const size = buf.length;
    let p = pos % size;
    if (p < 0) p += size;
    const i0 = Math.floor(p);
    const i1 = (i0 + 1) % size;
    const f = p - i0;
    return buf[i0] * (1 - f) + buf[i1] * f;
  }

  process(inputs, outputs, params) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || !output.length) return true;
    const ratio = params.ratio[0];
    const G = this.grain;
    const inc = (1 - ratio) / G;
    const n = output[0].length;
    const inCh = input && input.length ? input.length : 0;

    for (let i = 0; i < n; i++) {
      for (let c = 0; c < 2; c++) {
        const src = inCh ? input[Math.min(c, inCh - 1)] : null;
        this.buf[c][this.w] = src ? src[i] : 0;
      }

      this.phase += inc;
      if (this.phase >= 1) this.phase -= 1;
      if (this.phase < 0) this.phase += 1;
      const p2 = this.phase + 0.5 >= 1 ? this.phase - 0.5 : this.phase + 0.5;

      const d1 = this.phase * G;
      const d2 = p2 * G;
      const g1 = 0.5 - 0.5 * Math.cos(2 * Math.PI * this.phase);
      const g2 = 0.5 - 0.5 * Math.cos(2 * Math.PI * p2);

      for (let c = 0; c < 2; c++) {
        if (!output[c]) continue;
        const buf = this.buf[c];
        output[c][i] = this.read(buf, this.w - d1) * g1 + this.read(buf, this.w - d2) * g2;
      }

      this.w = (this.w + 1) % this.size;
    }
    return true;
  }
}

registerProcessor('pitch-shift', PitchShiftProcessor);
