{
const P = window.Pitch;
const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem('kv.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('kv.' + k, JSON.stringify(v)); } catch {} },
};
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const label = (m) => (m == null ? '–' : P.noteName(m));
const syl = (m) => P.NAMES_KO[((Math.round(m) % 12) + 12) % 12];
const clampM = (m) => Math.max(36, Math.min(96, m));
const sgn = (c) => (c > 0 ? '+' : '') + Math.round(c);

// 난이도: 쉬움 ±50 / 보통 ±30 / 어려움 ±15 센트
const TOL = [50, 30, 15];
const PATS = [[0, 2, 4, 2, 0], [0, 2, 4, 5, 7, 5, 4, 2, 0], [0, 4, 7, 4, 0], [0, 4, 7, 12, 7, 4, 0], [0, 2, 4, 5, 7, 9, 11, 12, 11, 9, 7, 5, 4, 2, 0], [0, 12, 0]];

const S = {
  mode: 'free', diff: store.get('diff', 1), expert: store.get('expert', 0),
  running: false, ctx: null, an: null, stream: null, buf: null, wake: null, muteUntil: 0,
  hist: [], recent: [], cur: null,
  // 자유
  stableNote: null, stableSince: 0, hi: null, lo: null,
  // 버티기
  hT: store.get('hT', 67), goal: store.get('goal', 5), hHeld: 0, hLastIn: 0, hBest: 0, hDone: false,
  // 스케일
  pid: store.get('pid', 1), pRoot: store.get('pRoot', 60), ptempo: store.get('ptempo', 550),
  pk: null, ph: 'idle', pRun: false, pNotes: [], pRes: [], pEval: null, segs: [], lsegs: [], pSess: null, pTimer: 0, pCur: -1, pSig: '',
};
const tol = () => TOL[S.diff] || 30;
const pat = () => PATS[S.pid] || PATS[1];

// ---------- 소리 ----------
function ac() {
  if (!S.ctx) S.ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (S.ctx.state === 'suspended') S.ctx.resume();
  return S.ctx;
}
function toneAt(freq, delay, dur, vol = 0.22, type = 'triangle') {
  try {
    const c = ac(), t = c.currentTime + delay;
    const o = c.createOscillator(), g = c.createGain();
    o.type = type; o.frequency.value = freq;
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vol, t + 0.015);
    g.gain.exponentialRampToValueAtTime(vol * 0.45, t + Math.min(0.3, dur * 0.6));
    g.gain.setValueAtTime(vol * 0.45, t + Math.max(0.02, dur - 0.08)); g.gain.linearRampToValueAtTime(0, t + dur);
    o.connect(g).connect(c.destination); o.start(t); o.stop(t + dur + 0.05);
  } catch {}
}
// 피아노 샘플: 3반음마다 하나씩 녹음된 소리를 불러와 가까운 음으로 살짝 높이거나 낮춰 재생
const NN = ['C', 'Cs', 'D', 'Ds', 'E', 'F', 'Fs', 'G', 'Gs', 'A', 'As', 'B'];
const BUF = {}, LOADING = {};
const sampleFor = (m) => Math.max(36, Math.min(108, 36 + Math.round((m - 36) / 3) * 3));
function loadSample(s) {
  if (BUF[s]) return Promise.resolve(BUF[s]);
  if (!LOADING[s]) {
    LOADING[s] = fetch(`piano/${NN[s % 12]}${Math.floor(s / 12) - 1}.mp3`)
      .then((r) => { if (!r.ok) throw new Error('load'); return r.arrayBuffer(); })
      .then((b) => new Promise((res, rej) => ac().decodeAudioData(b, res, rej)))
      .then((buf) => (BUF[s] = buf))
      .catch(() => { delete LOADING[s]; return null; });
  }
  return LOADING[s];
}
const preload = (ms) => Promise.all([...new Set(ms.map(sampleFor))].map(loadSample));
function pianoAt(m, delay, dur, vol = 0.8) {
  const s = sampleFor(m), b = BUF[s];
  if (!b) { toneAt(P.freqOf(m), delay, dur, 0.22); loadSample(s); return; } // 아직 못 받았으면 임시 소리
  try {
    const c = ac(), t = c.currentTime + delay;
    const src = c.createBufferSource(), g = c.createGain();
    src.buffer = b; src.playbackRate.value = Math.pow(2, (m - s) / 12);
    g.gain.setValueAtTime(vol, t); g.gain.setValueAtTime(vol, t + dur);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur + 0.25); // 건반에서 손을 떼는 느낌
    src.connect(g).connect(c.destination); src.start(t); src.stop(t + dur + 0.3);
  } catch {}
}
function playTone(m, dur = 1.2) {
  pianoAt(m, 0, dur);
  S.muteUntil = performance.now() + dur * 1000 + 400; // 기준음이 마이크로 들어가 채점되는 것 방지
}

// ---------- 마이크 ----------
async function start() {
  $('err').hidden = true;
  try {
    ac();
    if (S.ctx.state === 'suspended') await S.ctx.resume();
    S.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch (e) {
    const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
    showErr(denied ? '마이크 권한이 꺼져 있어요. 앱 정보 → 권한 → 마이크를 허용해 주세요.' : '마이크를 열 수 없어요. 다른 앱이 마이크를 쓰고 있는지 확인해 주세요.');
    return;
  }
  const src = S.ctx.createMediaStreamSource(S.stream);
  S.an = S.ctx.createAnalyser(); S.an.fftSize = 2048;
  src.connect(S.an);
  S.buf = new Float32Array(S.an.fftSize);
  S.running = true; S.hist = []; S.recent = [];
  $('mic').textContent = '마이크 끄기'; $('mic').classList.add('on');
  try { S.wake = await navigator.wakeLock.request('screen'); } catch {}
  requestAnimationFrame(loop);
}
function stop() {
  if (!S.running) return;
  S.running = false;
  S.stream && S.stream.getTracks().forEach((t) => t.stop());
  try { S.wake && S.wake.release(); } catch {}
  $('mic').textContent = '마이크 켜기'; $('mic').classList.remove('on');
  saveSession();
  S.cur = null; render(null); renderPat(); draw();
}
function showErr(t) { $('err').textContent = t; $('err').hidden = false; }
$('mic').onclick = () => (S.running ? stop() : start());
document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });

// ---------- 메인 루프 ----------
let last = 0;
function loop(now) {
  if (!S.running) return;
  const dt = last ? Math.min(0.1, (now - last) / 1000) : 0; last = now;
  S.an.getFloatTimeDomainData(S.buf);
  const r = P.detect(S.buf, S.ctx.sampleRate);
  let m = null;
  if (r && r.clarity > 0.8) {
    S.recent.push(P.midiOf(r.freq)); if (S.recent.length > 5) S.recent.shift();
    const s = [...S.recent].sort((a, b) => a - b); m = s[s.length >> 1];
  } else S.recent.length = 0;
  if (now < S.muteUntil) m = null;
  S.cur = m;
  S.hist.push({ t: now, m }); while (S.hist.length && now - S.hist[0].t > 9000) S.hist.shift();
  update(m, now, dt);
  render(m);
  draw();
  requestAnimationFrame(loop);
}

const segAt = (t) => S.segs.find((s) => t >= s.t0 && t < s.t1);
function target() {
  if (S.mode === 'hold') return S.hT;
  if (S.mode === 'pat') { const sg = S.pRun && S.ph === 'sing' && segAt(performance.now()); return sg ? sg.m : null; }
  return null;
}

function update(m, now, dt) {
  if (S.mode === 'free') {
    if (m == null) { S.stableNote = null; return; }
    const n = Math.round(m);
    if (Math.abs(m - n) > 0.4 || n !== S.stableNote) { S.stableNote = n; S.stableSince = now; return; }
    if (now - S.stableSince > 500) {
      if (S.hi == null || n > S.hi) S.hi = n;
      if (S.lo == null || n < S.lo) S.lo = n;
      $('fHi').textContent = label(S.hi); $('fLo').textContent = label(S.lo);
    }
  } else if (S.mode === 'hold') {
    const inTol = m != null && Math.abs((m - S.hT) * 100) <= tol();
    if (inTol) { S.hHeld += dt; S.hLastIn = now; }
    else if (now - S.hLastIn > 200) { if (S.hHeld > 0.5) $('hMsg').textContent = `방금 ${S.hHeld.toFixed(1)}초`; S.hHeld = 0; S.hDone = false; }
    if (S.hHeld > S.hBest) S.hBest = S.hHeld;
    if (!S.hDone && S.hHeld >= S.goal) { S.hDone = true; buzz(); $('hMsg').textContent = '성공!'; flash('p-hold'); }
    renderHoldLive();
  } else if (S.mode === 'pat') updatePat(m, now);
}
function buzz() { try { navigator.vibrate && navigator.vibrate(60); } catch {} }
function flash(id) { const el = $(id); el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }

// ---------- 위쪽 표시 (음 이름 + 블록) ----------
function render(m) {
  const t = target(), T = tol();
  $('zone').style.width = ((T / 100) * 90) + '%';
  const blk = $('blk'), zone = $('zone');
  const hasT = t != null || S.mode === 'hold';
  $('tl').textContent = hasT ? '목표 음' : '지금 내는 음';
  if (m == null) {
    $('note').textContent = t != null ? label(t) : S.mode === 'hold' ? label(S.hT) : '–';
    $('note').className = 'note';
    let st = '';
    if (!S.running) st = S.mode === 'pat' ? (S.pRun ? '' : '시작을 누르세요') : '아래 버튼으로 마이크를 켜세요';
    else if (S.mode === 'pat' && S.pRun) st = { listen: '잘 들어 보세요', count: '준비…', sing: '소리를 내 보세요', result: '' }[S.ph] || '';
    else st = hasT ? '소리를 내 보세요' : '듣고 있어요…';
    $('status').textContent = st; $('status').className = 'status';
    blk.className = 'blk'; zone.classList.remove('hit');
    $('xp').textContent = '';
    return;
  }
  const ref = t != null ? t : Math.round(m);
  const c = (m - ref) * 100, ok = Math.abs(c) <= T;
  $('note').textContent = t != null || S.mode === 'hold' ? label(ref) : P.noteName(m);
  $('note').className = 'note ' + (ok ? 'ok' : 'off');
  let st;
  if (ok) st = '맞아요!';
  else if (Math.abs(c) > 150) st = c > 0 ? '너무 높아요 ▼' : '너무 낮아요 ▲';
  else st = c > 0 ? '조금 높아요 ▼' : '조금 낮아요 ▲';
  $('status').textContent = st; $('status').className = 'status ' + (ok ? 'ok' : 'off');
  blk.style.left = (50 + Math.max(-1, Math.min(1, c / 100)) * 46) + '%';
  blk.className = 'blk on ' + (ok ? 'ok' : 'off');
  zone.classList.toggle('hit', ok);
  if (S.expert) $('xp').textContent = `내 음 ${P.noteName(m)} (${P.noteName(m, true)}) · ${P.freqOf(m).toFixed(1)}Hz · ${sgn(c)}센트`;
}

// ---------- 그래프 (노래방 음정바) ----------
const cv = $('cv'), cx = cv.getContext('2d');
let center = 64;
function draw() {
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  if (!W || !H) return;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  cx.setTransform(dpr, 0, 0, dpr, 0, 0); cx.clearRect(0, 0, W, H);
  const isPat = S.mode === 'pat', T = tol() / 100, t = target();
  const key = S.pk != null ? S.pk : S.pRoot, top = Math.max(...pat());
  const lastV = [...S.hist].reverse().find((p) => p.m != null);
  const want = isPat ? key + top / 2 : S.mode === 'hold' ? S.hT : lastV ? lastV.m : center;
  center += (want - center) * (S.running ? 0.08 : 1);
  const span = isPat ? Math.max(6, top / 2 + 2.5) : 6, L = 40;
  const y = (m) => H / 2 - ((m - center) / span) * (H / 2 - 8);
  // 시간축: 스케일은 지금 위치를 30%에 두고 앞으로 올 음을 보여 줌
  const now = performance.now(), win = isPat ? 6000 : 8000, nowF = isPat ? 0.3 : 1;
  const x = (tt) => L + (W - L) * (nowF + (tt - now) / win);
  cx.font = '12px Pretendard, sans-serif'; cx.textBaseline = 'middle';
  let lastLy = -99;
  for (let n = Math.floor(center - span) - 1; n <= Math.ceil(center + span) + 1; n++) {
    const yy = y(n); if (yy < -6 || yy > H + 6) continue;
    const nat = [0, 2, 4, 5, 7, 9, 11].includes(((n % 12) + 12) % 12);
    if (!nat) continue;
    cx.strokeStyle = '#272a3d'; cx.lineWidth = 1;
    cx.beginPath(); cx.moveTo(L, yy); cx.lineTo(W, yy); cx.stroke();
    const pc = ((n % 12) + 12) % 12;
    if ((S.expert || [0, 4, 7].includes(pc)) && Math.abs(yy - lastLy) >= 15) { cx.fillStyle = '#6d7090'; cx.fillText(S.expert ? P.noteName(n) : syl(n), 8, yy); lastLy = yy; }
  }
  const bar = (m, x0, x1, fill, stroke) => {
    x0 = Math.max(L, x0); x1 = Math.min(W, x1); if (x1 <= x0) return;
    const y0 = y(m + T), h = Math.max(6, y(m - T) - y0), r = Math.min(6, h / 2);
    cx.beginPath(); cx.roundRect ? cx.roundRect(x0, y0, x1 - x0, h, r) : cx.rect(x0, y0, x1 - x0, h);
    if (fill) { cx.fillStyle = fill; cx.fill(); }
    if (stroke) { cx.strokeStyle = stroke; cx.lineWidth = 1.5; cx.stroke(); }
  };
  if (S.mode === 'hold') bar(S.hT, L, W, 'rgba(255,194,75,.14)', 'rgba(255,194,75,.5)');
  if (isPat && !S.pRun) { // 시작 전: 부를 모양 미리 보기
    const bt = Math.min(S.ptempo, (win * 0.68) / pat().length);
    pat().forEach((d, i) => bar(key + d, x(now + 300 + i * bt), x(now + 300 + (i + 1) * bt) - 3, 'rgba(255,194,75,.12)', 'rgba(255,194,75,.4)'));
  }
  if (isPat) {
    for (const s of S.lsegs) bar(s.m, x(s.t0), x(s.t1) - 3, 'rgba(139,143,217,.16)', 'rgba(139,143,217,.5)');
    for (const s of S.segs) {
      const f = s.r === 'good' ? 'rgba(255,194,75,.75)' : s.r === 'bad' ? 'rgba(255,107,87,.6)' : 'rgba(255,194,75,.2)';
      bar(s.m, x(s.t0), x(s.t1) - 3, f, s.r ? null : 'rgba(255,194,75,.7)');
    }
    const nx = x(now);
    cx.strokeStyle = 'rgba(241,239,232,.35)'; cx.lineWidth = 1.5; cx.beginPath(); cx.moveTo(nx, 0); cx.lineTo(nx, H); cx.stroke();
  }
  // 내 목소리 선
  cx.lineWidth = 3.5; cx.lineCap = 'round'; cx.lineJoin = 'round';
  let pen = false, prev = null;
  for (const p of S.hist) {
    if (p.m == null || x(p.t) < L) { if (pen) cx.stroke(); pen = false; prev = null; continue; }
    const sg = isPat ? segAt(p.t) : null;
    const ref = isPat ? (sg ? sg.m : null) : S.mode === 'hold' ? S.hT : Math.round(p.m);
    const col = ref == null ? '#c9cbe0' : Math.abs((p.m - ref) * 100) <= tol() ? '#ffc24b' : '#ff6b57';
    const px = x(p.t), py = y(p.m);
    if (!pen || col !== prev) { if (pen) { cx.lineTo(px, py); cx.stroke(); } cx.strokeStyle = col; cx.beginPath(); cx.moveTo(px, py); pen = true; prev = col; }
    else cx.lineTo(px, py);
  }
  if (pen) cx.stroke();
}
new ResizeObserver(() => draw()).observe(cv);

// ---------- 스케일 ----------
async function patGo() {
  if (!S.running) { await start(); if (!S.running) return; }
  clearTimeout(S.pTimer);
  if (S.pk == null) S.pk = S.pRoot;
  if (!S.pSess) S.pSess = { from: S.pk, sets: 0, acc: 0, best: null };
  S.pRun = true;
  const notes = pat().map((x) => S.pk + x), beat = S.ptempo, n = notes.length;
  await preload(notes);
  if (!S.pRun) return;
  preload(notes.map((m) => m + 1)); // 다음 키도 미리 받아 둠
  const now = performance.now() + 150;
  // 1) 먼저 들려주기
  S.lsegs = notes.map((m, i) => {
    const d = i === n - 1 ? beat * 1.4 : beat * 0.92;
    pianoAt(m, (now - performance.now() + i * beat) / 1000, d / 1000);
    return { m, t0: now + i * beat, t1: now + i * beat + d };
  });
  const listenEnd = now + (n - 1) * beat + beat * 1.4 + 350;
  // 2) 준비 신호 두 번 (딱 딱)
  for (let k = 0; k < 2; k++) toneAt(1320, (listenEnd - performance.now() + k * beat) / 1000, 0.06, 0.18, 'sine');
  const sing = listenEnd + 2 * beat, lastLen = beat * 1.5;
  S.muteUntil = sing - 40;
  S.pListenEnd = listenEnd; S.pSing = sing; S.pEnd = sing + (n - 1) * beat + lastLen;
  S.pNotes = notes; S.pEval = null; S.pCur = -1;
  S.pRes = notes.map(() => ({ f: 0, hit: 0, v: [] }));
  S.segs = notes.map((m, i) => ({ m, t0: sing + i * beat, t1: sing + i * beat + (i === n - 1 ? lastLen : beat), r: null }));
  S.ph = 'listen'; S.pSig = '';
  renderPat();
}
function patHalt() {
  clearTimeout(S.pTimer);
  S.pRun = false; S.ph = 'idle'; S.segs = []; S.lsegs = []; S.pk = null; S.pEval = null; S.pNotes = [];
}
const evalNote = (r) => r.f > 0 && r.hit / r.f >= 0.5;
function updatePat(m, now) {
  if (!S.pRun || S.ph === 'result' || S.ph === 'idle') return;
  const ph = now < S.pListenEnd ? 'listen' : now < S.pSing ? 'count' : now < S.pEnd ? 'sing' : 'result';
  S.ph = ph;
  if (ph === 'sing') {
    const i = S.segs.findIndex((s) => now >= s.t0 && now < s.t1);
    if (i >= 0) {
      const sg = S.segs[i], fr = (now - sg.t0) / (sg.t1 - sg.t0), r = S.pRes[i];
      if (fr >= 0.25 && fr <= 0.97) { // 음이 바뀌는 순간은 빼고 채점
        r.f++;
        if (m != null) { const c = (m - sg.m) * 100; r.v.push(c); if (Math.abs(c) <= tol()) r.hit++; }
      }
    }
    if (i !== S.pCur) {
      if (S.pCur >= 0) S.segs[S.pCur].r = evalNote(S.pRes[S.pCur]) ? 'good' : 'bad';
      S.pCur = i; renderPat();
    }
  } else if (ph === 'result') finishSet();
  else if (ph !== S.pSig) { S.pSig = ph; renderPat(); }
}
function finishSet() {
  const med = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
  S.pEval = S.pRes.map((r) => ({ ok: evalNote(r), c: med(r.v) }));
  S.segs.forEach((s, i) => { s.r = S.pEval[i].ok ? 'good' : 'bad'; });
  const good = S.pEval.filter((e) => e.ok).length, n = S.pEval.length;
  const cs = S.pEval.filter((e) => e.c != null).map((e) => e.c);
  S.pAvg = cs.length ? cs.reduce((a, b) => a + b, 0) / cs.length : null;
  S.pGood = good; S.pAcc = Math.round((good / n) * 100);
  S.pSess.sets++; S.pSess.acc += S.pAcc;
  S.pPassed = S.pAcc >= 80;
  if (S.pPassed) {
    if (S.pSess.best == null || S.pk > S.pSess.best) S.pSess.best = S.pk;
    buzz(); flash('p-pat');
    const nk = clampM(S.pk + 1);
    if (nk !== S.pk) S.pTimer = setTimeout(() => { if (S.pRun && S.running && S.mode === 'pat') { S.pk = nk; patGo(); } }, 2000);
  }
  S.ph = 'result';
  renderPat();
}
function renderPat() {
  $('pSel').value = String(S.pid); $('pTempo').value = String(S.ptempo);
  $('pRoot').textContent = label(S.pRoot);
  const key = S.pk != null ? S.pk : S.pRoot;
  const notes = S.pNotes.length ? S.pNotes : pat().map((x) => key + x);
  const ph = S.pRun ? S.ph : 'idle';
  let msg;
  if (ph === 'idle') msg = '시작을 누르면 먼저 들려줘요';
  else if (ph === 'listen') msg = `${label(key)} 키 · 잘 들어 보세요`;
  else if (ph === 'count') msg = '딱 딱 — 이제 따라 부르세요';
  else if (ph === 'sing') msg = '따라 부르세요';
  else {
    const n = notes.length, lean = S.pAvg != null && Math.abs(S.pAvg) >= 12 ? (S.pAvg > 0 ? ' · 조금 높게 부르는 편' : ' · 조금 낮게 부르는 편') : '';
    msg = (S.pPassed ? (S.pGood === n ? '완벽해요! ' : '잘했어요! ') : '아쉬워요 · ') + `${n}개 중 ${S.pGood}개 성공` + lean + (S.pPassed ? ' → 다음 키' : '');
  }
  $('pMsg').textContent = msg;
  $('pMsg').className = 'msg ' + (ph === 'result' ? (S.pPassed ? 'ok' : 'off') : '');
  $('pDots').className = 'dots' + (S.expert ? ' dotx' : '');
  $('pDots').innerHTML = notes.map((m, i) => {
    const e = S.pEval && S.pEval[i];
    const sg = S.segs[i];
    const r = e ? (e.ok ? 'good' : 'bad') : sg && sg.r;
    let cls = 'dot' + (r ? ' ' + r : ph === 'sing' && i === S.pCur ? ' cur' : '');
    const sub = S.expert && e ? `<small>${e.c == null ? '–' : sgn(e.c)}</small>` : '';
    return `<span class="${cls}">${S.expert ? P.noteName(m) : syl(m)}${sub}</span>`;
  }).join('');
  const waiting = ph === 'result' && !S.pPassed;
  $('pGo').hidden = S.pRun; $('pStop').hidden = !S.pRun;
  $('pAgain').hidden = !waiting; $('pNext').hidden = !waiting;
  $('pSel').disabled = S.pRun; $('pTempo').disabled = S.pRun;
}
$('pSel').onchange = (e) => { S.pid = +e.target.value; store.set('pid', S.pid); S.pNotes = []; renderPat(); draw(); };
$('pTempo').onchange = (e) => { S.ptempo = +e.target.value; store.set('ptempo', S.ptempo); };

// ---------- 버티기 ----------
function renderHold() {
  $('hT').textContent = label(S.hT);
  document.querySelectorAll('[data-g=goal] .chip').forEach((b) => b.setAttribute('aria-pressed', String(+b.dataset.v === S.goal)));
  renderHoldLive();
}
function renderHoldLive() {
  $('hNow').textContent = S.expert ? S.hHeld.toFixed(1) + '초' : Math.floor(S.hHeld) + '초';
  $('hBest').textContent = S.hBest.toFixed(1) + '초';
  $('hBar').style.width = Math.min(100, (S.hHeld / S.goal) * 100) + '%';
}
document.querySelector('[data-g=goal]').addEventListener('click', (e) => {
  const b = e.target.closest('.chip'); if (!b) return;
  S.goal = +b.dataset.v; store.set('goal', S.goal); S.hHeld = 0; S.hDone = false; renderHold();
});

// ---------- 버튼 ----------
const actions = {
  tUp() { S.hT = clampM(S.hT + 1); store.set('hT', S.hT); S.hBest = 0; S.hHeld = 0; renderHold(); render(S.cur); },
  tDown() { S.hT = clampM(S.hT - 1); store.set('hT', S.hT); S.hBest = 0; S.hHeld = 0; renderHold(); render(S.cur); },
  ref() { playTone(S.hT); },
  pUp() { if (S.pRun) return; S.pRoot = clampM(S.pRoot + 1); store.set('pRoot', S.pRoot); S.pNotes = []; renderPat(); },
  pDown() { if (S.pRun) return; S.pRoot = clampM(S.pRoot - 1); store.set('pRoot', S.pRoot); S.pNotes = []; renderPat(); },
  pGo() { patGo(); },
  pAgain() { patGo(); },
  pNext() { S.pk = clampM(S.pk + 1); patGo(); },
  pStop() { saveSession(); renderPat(); },
  clear() {
    const b = $('clearBtn');
    if (b.dataset.armed) { store.set('log', []); delete b.dataset.armed; b.textContent = '기록 전체 삭제'; renderLog(); }
    else { b.dataset.armed = 1; b.textContent = '한 번 더 누르면 삭제'; setTimeout(() => { delete b.dataset.armed; b.textContent = '기록 전체 삭제'; }, 3000); }
  },
};
document.addEventListener('click', (e) => { const b = e.target.closest('[data-a]'); if (b && actions[b.dataset.a]) actions[b.dataset.a](); });

// 난이도 / 전문가
function renderTop() {
  document.querySelectorAll('#diff button').forEach((b) => b.setAttribute('aria-pressed', String(+b.dataset.d === S.diff)));
  $('expert').setAttribute('aria-pressed', String(!!S.expert));
  $('xp').hidden = !S.expert;
}
$('diff').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  S.diff = +b.dataset.d; store.set('diff', S.diff); S.hHeld = 0; S.hDone = false;
  renderTop(); render(S.cur); draw();
});
$('expert').onclick = () => { S.expert = S.expert ? 0 : 1; store.set('expert', S.expert); renderTop(); renderPat(); renderHoldLive(); render(S.cur); draw(); };

// ---------- 기록 ----------
const DN = ['쉬움', '보통', '어려움'];
function addLog(rec) { const l = store.get('log', []); l.unshift({ d: today(), df: S.diff, ...rec }); store.set('log', l.slice(0, 300)); }
function saveSession() {
  if (S.mode === 'free' && S.hi != null) { addLog({ k: 'free', hi: S.hi, lo: S.lo }); S.hi = S.lo = null; $('fHi').textContent = $('fLo').textContent = '–'; }
  if (S.mode === 'hold' && S.hBest >= 0.5) { addLog({ k: 'hold', t: S.hT, s: +S.hBest.toFixed(1) }); S.hBest = 0; renderHoldLive(); }
  patHalt();
  if (S.pSess && S.pSess.sets > 0) {
    const ps = S.pSess;
    addLog({ k: 'pat', p: S.pid, from: ps.from, best: ps.best, hi: ps.best != null ? ps.best + Math.max(...pat()) : null, sets: ps.sets, avg: Math.round(ps.acc / ps.sets) });
  }
  S.pSess = null;
}
function renderLog() {
  const l = store.get('log', []);
  const his = l.map((r) => r.hi).filter((v) => v != null);
  $('lHi').textContent = his.length ? label(Math.max(...his)) : '–';
  const bh = l.filter((r) => r.k === 'hold').reduce((a, r) => (!a || r.s > a.s ? r : a), null);
  $('lHold').textContent = bh ? `${bh.s}초` : '–';
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const pn = ['도레미레도', '도레미파솔', '도미솔', '도미솔도', '장음계', '옥타브 점프'];
  const row = (r) => {
    const df = r.df != null ? ` · ${DN[r.df]}` : '';
    let what, val;
    if (r.k === 'pat') { what = `스케일 ${pn[r.p] || ''}${df}`; val = r.best != null ? `${label(r.best)} 키까지` : `${r.avg}%`; }
    else if (r.k === 'hold') { what = `버티기 ${label(r.t)}${df}`; val = `${r.s}초`; }
    else if (r.k === 'free') { what = `자유 ${label(r.lo)}~${label(r.hi)}`; val = label(r.hi); }
    else { what = '음 오르기'; val = label(r.hi); }
    return `<li><time>${esc(String(r.d).slice(5).replace('-', '.'))}</time><span>${esc(what)}</span><b>${esc(val)}</b></li>`;
  };
  $('lList').innerHTML = l.length ? l.slice(0, 60).map(row).join('') : '<li style="display:block;color:var(--dim)">아직 기록이 없어요. 연습하고 마이크를 끄면 여기에 쌓여요.</li>';
}

// ---------- 탭 ----------
document.querySelector('.tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  saveSession();
  S.mode = b.dataset.m;
  document.querySelectorAll('.tabs button').forEach((x) => x.setAttribute('aria-selected', String(x === b)));
  for (const k of ['free', 'hold', 'pat', 'log']) $('p-' + k).hidden = k !== S.mode;
  S.hHeld = 0; S.hDone = false; $('hMsg').textContent = '';
  if (S.mode === 'log') renderLog();
  renderHold(); renderPat(); render(S.cur); draw();
});

window.__kv = S; // 테스트용
renderTop(); renderHold(); renderPat(); render(null); draw();
setTimeout(() => preload([...pat().map((x) => S.pRoot + x), S.hT]), 800);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
