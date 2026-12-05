// 코코 보이스 — 음정 검출 (YIN 알고리즘)
(function (root) {
  const NAMES_KO = ['도', '도#', '레', '레#', '미', '파', '파#', '솔', '솔#', '라', '라#', '시'];
  const NAMES_EN = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  // buf: Float32Array, sr: 샘플레이트. 반환 {freq, clarity} 또는 null
  function detect(buf, sr, minF = 65, maxF = 1400) {
    const n = buf.length;
    let rms = 0;
    for (let i = 0; i < n; i++) rms += buf[i] * buf[i];
    rms = Math.sqrt(rms / n);
    if (rms < 0.008) return null;

    const tauMin = Math.max(2, Math.floor(sr / maxF));
    const tauMax = Math.min(Math.floor(sr / minF), Math.floor(n / 2));
    const w = n - tauMax;
    const d = new Float32Array(tauMax + 1);
    for (let tau = 1; tau <= tauMax; tau++) {
      let s = 0;
      for (let i = 0; i < w; i++) {
        const x = buf[i] - buf[i + tau];
        s += x * x;
      }
      d[tau] = s;
    }
    // 누적 평균 정규화
    const c = new Float32Array(tauMax + 1);
    c[0] = 1;
    let run = 0;
    for (let tau = 1; tau <= tauMax; tau++) {
      run += d[tau];
      c[tau] = run > 0 ? (d[tau] * tau) / run : 1;
    }
    const TH = 0.15;
    let tau = -1;
    for (let t = tauMin; t <= tauMax; t++) {
      if (c[t] < TH) {
        while (t + 1 <= tauMax && c[t + 1] < c[t]) t++;
        tau = t;
        break;
      }
    }
    if (tau < 0) return null;
    // 포물선 보간
    let better = tau;
    if (tau > 1 && tau < tauMax) {
      const a = c[tau - 1], b = c[tau], e = c[tau + 1];
      const den = a + e - 2 * b;
      if (den !== 0) better = tau + (a - e) / (2 * den);
    }
    const freq = sr / better;
    if (freq < minF || freq > maxF) return null;
    return { freq, clarity: 1 - c[tau], rms };
  }

  const midiOf = (f) => 69 + 12 * Math.log2(f / 440);
  const freqOf = (m) => 440 * Math.pow(2, (m - 69) / 12);
  function noteName(m, en) {
    const r = Math.round(m);
    const names = en ? NAMES_EN : NAMES_KO;
    return names[((r % 12) + 12) % 12] + (Math.floor(r / 12) - 1);
  }

  const api = { detect, midiOf, freqOf, noteName, NAMES_KO, NAMES_EN };
  if (typeof module !== 'undefined') module.exports = api;
  else root.Pitch = api;
})(this);
