{
const P = window.Pitch;
const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem('kv.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('kv.' + k, JSON.stringify(v)); } catch {} },
};
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const label = (m) => (m == null ? '–' : P.noteName(m));

// ---------- 상태 ----------
const S = {
  mode: 'free', running: false, ctx: null, an: null, stream: null, buf: null, wake: null,
  hist: [], recent: [], cur: null,
  // 자유
  stableNote: null, stableSince: 0, hi: null, lo: null,
  // 버티기
  hT: store.get('hT', 67), tol: store.get('tol', 25), goal: store.get('goal', 5),
  hHeld: 0, hLastIn: 0, hBest: 0, hDone: false,
  // 음계
  sStart: store.get('sStart', 60), auto: store.get('auto', 1), sStep: 0, sHeld: 0, sMax: null,
  // 스케일
  pid: store.get('pid', 1), pRoot: store.get('pRoot', 60), pdir: store.get('pdir', 1), ptempo: store.get('ptempo', 550), ptol: store.get('ptol', 35),
  pk: null, ph: 'idle', pRun: false, pNotes: [], pRes: [], pEval: null, segs: [], pSess: null, pTimer: 0, pSig: '',
};
const PATS = [
  { n: '3음', s: [0, 2, 4, 2, 0] },
  { n: '5음 스케일', s: [0, 2, 4, 5, 7, 5, 4, 2, 0] },
  { n: '아르페지오', s: [0, 4, 7, 4, 0] },
  { n: '옥타브 아르페지오', s: [0, 4, 7, 12, 7, 4, 0] },
  { n: '장음계 1옥타브', s: [0, 2, 4, 5, 7, 9, 11, 12, 11, 9, 7, 5, 4, 2, 0] },
  { n: '옥타브 점프', s: [0, 12, 0] },
];
const pat = () => PATS[S.pid] || PATS[1];

// ---------- 눈금 ----------
{
  const g = $('ticks'); let h = '';
  for (let c = -50; c <= 50; c += 10) {
    const a = (c / 50) * 80 * Math.PI / 180, r1 = 80 + 9, r2 = c % 50 === 0 ? 80 + 16 : 80 + 13;
    const x1 = 100 + r1 * Math.sin(a), y1 = 100 - r1 * Math.cos(a), x2 = 100 + r2 * Math.sin(a), y2 = 100 - r2 * Math.cos(a);
    h += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="#5a5d75" stroke-width="${c === 0 ? 2.5 : 1.2}"/>`;
  }
  g.innerHTML = h;
}
function setTolArc(tol) {
  const deg = (tol / 50) * 80, r = 80;
  const p = (d) => { const a = d * Math.PI / 180; return `${(100 + r * Math.sin(a)).toFixed(2)} ${(100 - r * Math.cos(a)).toFixed(2)}`; };
  $('tolArc').setAttribute('d', `M${p(-deg)} A${r} ${r} 0 0 1 ${p(deg)}`);
}

// ---------- 기준음 ----------
function ac() {
  if (!S.ctx) S.ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (S.ctx.state === 'suspended') S.ctx.resume();
  return S.ctx;
}
// 피아노 비슷한 소리: 빠르게 올라가 천천히 줄어듦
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
function playTone(m, dur = 0.9) {
  toneAt(P.freqOf(m), 0, dur, 0.25);
  S.muteUntil = performance.now() + dur * 1000 + 120; // 기준음이 마이크로 들어가 통과되는 것 방지
}

// ---------- 마이크 ----------
async function start() {
  $('err').hidden = true;
  try {
    if (!S.ctx) S.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (S.ctx.state === 'suspended') await S.ctx.resume();
    S.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch (e) {
    const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
    showErr(denied ? '마이크 권한이 꺼져 있어요. 주소창 왼쪽 자물쇠(또는 앱 정보) → 권한 → 마이크를 허용해 주세요.' : '마이크를 열 수 없어요. 다른 앱이 마이크를 쓰고 있는지 확인해 주세요.');
    return;
  }
  const src = S.ctx.createMediaStreamSource(S.stream);
  S.an = S.ctx.createAnalyser(); S.an.fftSize = 2048;
  src.connect(S.an);
  S.buf = new Float32Array(S.an.fftSize);
  S.running = true; S.hist = []; S.recent = [];
  $('sr').textContent = Math.round(S.ctx.sampleRate / 1000) + 'kHz';
  $('mic').textContent = '마이크 끄기'; $('mic').classList.add('on');
  try { S.wake = await navigator.wakeLock.request('screen'); } catch {}
  if (S.mode === 'scale' && S.auto) playTone(scaleTarget());
  requestAnimationFrame(loop);
}
function stop() {
  if (!S.running) return;
  S.running = false;
  S.stream && S.stream.getTracks().forEach((t) => t.stop());
  try { S.wake && S.wake.release(); } catch {}
  $('mic').textContent = '마이크 켜기'; $('mic').classList.remove('on');
  saveSession();
  S.cur = null; render(null); renderPat();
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
  if (S.muteUntil && now < S.muteUntil) m = null;
  S.cur = m;
  S.hist.push({ t: now, m }); while (S.hist.length && now - S.hist[0].t > 8000) S.hist.shift();
  update(m, now, dt);
  render(m);
  draw();
  requestAnimationFrame(loop);
}

function target() {
  if (S.mode === 'pat') { const sg = S.ph === 'sing' && segAt(performance.now()); return sg ? sg.m : null; }
  return S.mode === 'hold' ? S.hT : S.mode === 'scale' ? scaleTarget() : null;
}
const segAt = (t) => S.segs.find((s) => t >= s.t0 && t < s.t1);
const tolNow = () => (S.mode === 'hold' ? S.tol : S.mode === 'scale' ? 35 : S.mode === 'pat' ? S.ptol : 15);
const scaleTarget = () => S.sStart + S.sStep;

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
    const inTol = m != null && Math.abs((m - S.hT) * 100) <= S.tol;
    if (inTol) { S.hHeld += dt; S.hLastIn = now; }
    else if (now - S.hLastIn > 200) { if (S.hHeld > 0.3) $('hMsg').textContent = `방금 ${S.hHeld.toFixed(1)}초`; S.hHeld = 0; S.hDone = false; }
    if (S.hHeld > S.hBest) S.hBest = S.hHeld;
    if (!S.hDone && S.hHeld >= S.goal) { S.hDone = true; buzz(); $('hMsg').textContent = '목표 달성!'; flash('p-hold'); }
    $('hNow').textContent = S.hHeld.toFixed(1) + '초'; $('hBest').textContent = S.hBest.toFixed(1) + '초';
    $('hBar').style.width = Math.min(100, (S.hHeld / S.goal) * 100) + '%';
  } else if (S.mode === 'scale') {
    const t = scaleTarget();
    const inTol = m != null && Math.abs((m - t) * 100) <= 35;
    S.sHeld = inTol ? S.sHeld + dt : Math.max(0, S.sHeld - dt * 2);
    if (S.sHeld >= 1.2) {
      S.sMax = t; S.sStep++; S.sHeld = 0; buzz(); flash('p-scale');
      if (S.auto) setTimeout(() => S.running && S.mode === 'scale' && playTone(scaleTarget()), 250);
    }
    renderScale();
  } else if (S.mode === 'pat') updatePat(m, now);
}
function buzz() { try { navigator.vibrate && navigator.vibrate(60); } catch {} }
function flash(id) { const el = $(id); el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }

// ---------- 표시 ----------
function render(m) {
  const t = target();
  const tol = tolNow();
  setTolArc(tol);
  if (m == null) {
    $('note').textContent = t != null ? label(t) : '–';
    $('note').className = 'note'; $('note').style.opacity = t != null ? 0.35 : 1;
    $('sub').textContent = S.running ? (t != null ? '목표 음을 내 보세요' : '듣고 있어요…') : '마이크를 켜고 소리를 내 보세요';
    $('cents').textContent = ''; $('needle').style.transform = 'rotate(0deg)';
    return;
  }
  $('note').style.opacity = 1;
  const ref = t != null ? t : Math.round(m);
  const c = (m - ref) * 100;
  const ok = Math.abs(c) <= tol;
  $('note').textContent = P.noteName(m);
  $('note').className = 'note ' + (ok ? 'ok' : 'off');
  $('sub').textContent = `${P.noteName(m, true)} · ${P.freqOf(m).toFixed(1)}Hz`;
  const cs = Math.round(c);
  let txt;
  if (t != null && Math.abs(c) > 50) txt = `목표(${label(t)})보다 ${Math.abs(c / 100).toFixed(1)}음 ${c > 0 ? '높아요' : '낮아요'}`;
  else txt = ok ? (Math.abs(cs) <= 3 ? '정확해요' : `${cs > 0 ? '+' : ''}${cs}센트 · 좋아요`) : `${cs > 0 ? '+' : ''}${cs}센트 · ${c > 0 ? '조금 높아요' : '조금 낮아요'}`;
  $('cents').textContent = txt; $('cents').className = 'cents ' + (ok ? 'ok' : 'off');
  const deg = Math.max(-1, Math.min(1, c / 50)) * 80;
  $('needle').style.transform = `rotate(${deg}deg)`;
}

const cv = $('cv'), cx = cv.getContext('2d');
let center = 64;
function draw() {
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  cx.setTransform(dpr, 0, 0, dpr, 0, 0); cx.clearRect(0, 0, W, H);
  const t = target();
  const vals = S.hist.filter((p) => p.m != null).map((p) => p.m);
  const pk = S.pk != null ? S.pk : S.pRoot, span0 = Math.max(...pat().s);
  const want = S.mode === 'pat' ? pk + span0 / 2 : t != null ? t : vals.length ? vals[vals.length - 1] : center;
  center += (want - center) * 0.08;
 const span = S.mode === 'pat' ? Math.max(7, span0 / 2 + 3) : 7, y = (m) => H / 2 - ((m - center) / span) * (H / 2);
  cx.font = '12px Pretendard, sans-serif'; cx.textBaseline = 'middle';
  for (let n = Math.floor(center - span) - 1; n <= Math.ceil(center + span) + 1; n++) {
    const yy = y(n); if (yy < -10 || yy > H + 10) continue;
    const nat = [0, 2, 4, 5, 7, 9, 11].includes(((n % 12) + 12) % 12);
    cx.strokeStyle = nat ? '#2f3247' : '#24263a'; cx.lineWidth = 1;
    cx.beginPath(); cx.moveTo(44, yy); cx.lineTo(W, yy); cx.stroke();
    if (nat) { cx.fillStyle = '#6d7090'; cx.fillText(P.noteName(n), 8, yy); }
  }
  if (t != null && S.mode !== 'pat') {
    const tol = tolNow() / 100;
    cx.fillStyle = 'rgba(255,194,75,.16)'; cx.fillRect(44, y(t + tol), W - 44, y(t - tol) - y(t + tol));
    cx.strokeStyle = 'rgba(255,194,75,.7)'; cx.setLineDash([5, 5]); cx.beginPath(); cx.moveTo(44, y(t)); cx.lineTo(W, y(t)); cx.stroke(); cx.setLineDash([]);
  }
  if (!S.hist.length) return;
  const now = S.hist[S.hist.length - 1].t, x = (tt) => W - ((now - tt) / 8000) * (W - 44);
  if (S.mode === 'pat') {
    const tl = S.ptol / 100;
    for (const sg of S.segs) {
      const x0 = Math.max(44, x(sg.t0)), x1 = Math.min(W, x(sg.t1));
      if (x1 <= x0) continue;
      cx.fillStyle = 'rgba(255,194,75,.16)'; cx.fillRect(x0, y(sg.m + tl), x1 - x0, y(sg.m - tl) - y(sg.m + tl));
      cx.strokeStyle = 'rgba(255,194,75,.75)'; cx.lineWidth = 1.5; cx.beginPath(); cx.moveTo(x0, y(sg.m)); cx.lineTo(x1, y(sg.m)); cx.stroke();
    }
  }
  cx.lineWidth = 3; cx.lineCap = 'round'; cx.lineJoin = 'round';
  let pen = false, prev = null;
  for (const p of S.hist) {
    if (p.m == null) { if (pen) cx.stroke(); pen = false; prev = null; continue; }
    const sg = S.mode === 'pat' ? segAt(p.t) : null;
    const ref = S.mode === 'pat' ? (sg ? sg.m : Math.round(p.m)) : t != null ? t : Math.round(p.m), ok = Math.abs((p.m - ref) * 100) <= tolNow();
    const col = ok ? '#ffc24b' : '#ff6b57';
    if (!pen || col !== prev) { if (pen) { const lx = x(p.t), ly = y(p.m); cx.lineTo(lx, ly); cx.stroke(); } cx.strokeStyle = col; cx.beginPath(); cx.moveTo(x(p.t), y(p.m)); pen = true; prev = col; }
    else cx.lineTo(x(p.t), y(p.m));
  }
  if (pen) cx.stroke();
}
new ResizeObserver(draw).observe(cv);

// ---------- 설정 UI ----------
function chips(g, v) { document.querySelectorAll(`[data-g=${g}] .chip`).forEach((b) => b.setAttribute('aria-pressed', String(+b.dataset.v === +v))); }
function renderHold() { $('hT').textContent = label(S.hT); chips('tol', S.tol); chips('goal', S.goal); }
function renderScale() {
  $('sStart').textContent = label(S.sStart); chips('auto', S.auto);
  $('sNow').textContent = label(scaleTarget()); $('sPass').textContent = S.sStep;
  $('sBar').style.width = Math.min(100, (S.sHeld / 1.2) * 100) + '%';
}
document.querySelectorAll('[data-g]').forEach((g) => g.addEventListener('click', (e) => {
  const b = e.target.closest('.chip'); if (!b) return;
  const k = g.dataset.g, v = +b.dataset.v; S[k] = v; store.set(k, v);
  if (k === 'tol' || k === 'goal') { S.hHeld = 0; S.hDone = false; renderHold(); }
  else if (k[0] === 'p') { if (k === 'pid' && !S.pRun) { S.pNotes = []; S.pEval = null; } renderPat(); draw(); }
  else renderScale();
}));
const clampM = (m) => Math.max(36, Math.min(96, m));
const actions = {
  tUp() { S.hT = clampM(S.hT + 1); store.set('hT', S.hT); S.hBest = 0; S.hHeld = 0; renderHold(); },
  tDown() { S.hT = clampM(S.hT - 1); store.set('hT', S.hT); S.hBest = 0; S.hHeld = 0; renderHold(); },
  ref() { playTone(S.hT, 1.2); },
  sUp() { saveScale(); S.sStart = clampM(S.sStart + 1); store.set('sStart', S.sStart); S.sStep = 0; S.sMax = null; renderScale(); },
  sDown() { saveScale(); S.sStart = clampM(S.sStart - 1); store.set('sStart', S.sStart); S.sStep = 0; S.sMax = null; renderScale(); },
  sRef() { playTone(scaleTarget(), 1.2); },
  sReset() { saveScale(); S.sStep = 0; S.sHeld = 0; S.sMax = null; renderScale(); if (S.running && S.auto) playTone(scaleTarget()); },
  sEnd() { if (saveScale()) { $('sNow').textContent = '저장했어요'; } S.sStep = 0; S.sHeld = 0; S.sMax = null; setTimeout(renderScale, 900); },
  pUp() { if (S.pRun) return; saveSession(); S.pRoot = clampM(S.pRoot + 1); store.set('pRoot', S.pRoot); S.pk = null; S.pNotes = []; S.pEval = null; renderPat(); },
  pDown() { if (S.pRun) return; saveSession(); S.pRoot = clampM(S.pRoot - 1); store.set('pRoot', S.pRoot); S.pk = null; S.pNotes = []; S.pEval = null; renderPat(); },
  pGo() { patGo(); },
  pAgain() { patGo(); },
  pNext() { S.pk = clampM(S.pk + S.pdir); patGo(); },
  pStop() { saveSession(); renderPat(); },
  clear() {
    const b = $('clearBtn');
    if (b.dataset.armed) { store.set('log', []); delete b.dataset.armed; b.textContent = '기록 전체 삭제'; renderLog(); }
    else { b.dataset.armed = 1; b.textContent = '한 번 더 누르면 삭제돼요'; setTimeout(() => { delete b.dataset.armed; b.textContent = '기록 전체 삭제'; }, 3000); }
  },
};
document.addEventListener('click', (e) => { const b = e.target.closest('[data-a]'); if (b && actions[b.dataset.a]) actions[b.dataset.a](); });

// ---------- 기록 ----------
function addLog(rec) { const l = store.get('log', []); l.unshift({ d: today(), ...rec }); store.set('log', l.slice(0, 300)); }
function saveScale() { if (S.sMax == null) return false; addLog({ k: 'scale', hi: S.sMax, from: S.sStart, n: S.sStep }); S.sMax = null; return true; }
function saveSession() {
  if (S.mode === 'free' && S.hi != null) { addLog({ k: 'free', hi: S.hi, lo: S.lo }); S.hi = S.lo = null; $('fHi').textContent = $('fLo').textContent = '–'; }
  if (S.mode === 'hold' && S.hBest >= 0.5) { addLog({ k: 'hold', t: S.hT, s: +S.hBest.toFixed(1), tol: S.tol }); S.hBest = 0; }
  if (S.mode === 'scale') saveScale();
  patHalt();
  if (S.pSess && S.pSess.sets > 0) {
    const ps = S.pSess;
    addLog({ k: 'pat', p: S.pid, from: ps.from, best: ps.best, hi: ps.best != null ? ps.best + Math.max(...pat().s) : null, sets: ps.sets, avg: Math.round(ps.acc / ps.sets) });
  }
  S.pSess = null;
}
function renderLog() {
  const l = store.get('log', []);
  const his = l.map((r) => r.hi).filter((v) => v != null);
  $('lHi').textContent = his.length ? label(Math.max(...his)) : '–';
  const holds = l.filter((r) => r.k === 'hold');
  const bh = holds.reduce((a, r) => (!a || r.s > a.s ? r : a), null);
  $('lHold').textContent = bh ? `${bh.s}초` : '–';
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const row = (r) => {
    if (r.k === 'pat') {
      const nm = (PATS[r.p] || PATS[1]).n;
      return `<li><time>${esc(String(r.d).slice(5).replace('-', '.'))}</time><span>${esc(`스케일 · ${nm} · ${r.best != null ? '최고 ' + label(r.best) + ' 키 통과' : label(r.from) + ' 키부터 ' + r.sets + '세트'}`)}</span><b>${esc(r.avg + '%')}</b></li>`;
    }
    const what = r.k === 'free' ? `자유 · ${label(r.lo)} ~ ${label(r.hi)}` : r.k === 'hold' ? `버티기 · ${label(r.t)} ±${r.tol}` : `음계 · ${label(r.from)}부터 ${r.n}단계`;
    const val = r.k === 'hold' ? `${r.s}초` : label(r.hi);
    return `<li><time>${esc(String(r.d).slice(5).replace('-', '.'))}</time><span>${esc(what)}</span><b>${esc(val)}</b></li>`;
  };
  $('lList').innerHTML = l.length ? l.slice(0, 60).map(row).join('') : '<li style="display:block;color:var(--dim)">아직 기록이 없어요. 연습하고 마이크를 끄면 여기에 쌓여요.</li>';
}


// ---------- 스케일 연습 ----------
async function patGo() {
  if (!S.running) { await start(); if (!S.running) return; }
  clearTimeout(S.pTimer);
  if (S.pk == null) S.pk = S.pRoot;
  if (!S.pSess) S.pSess = { from: S.pk, sets: 0, acc: 0, best: null };
  S.pRun = true;
  const notes = pat().s.map((x) => S.pk + x), beat = S.ptempo, n = notes.length;
  const now = performance.now();
  // 1) 패턴 들려주기
  notes.forEach((m, i) => toneAt(P.freqOf(m), (i * beat) / 1000, (i === n - 1 ? beat * 1.4 : beat * 0.92) / 1000));
  const listenEnd = now + (n - 1) * beat + beat * 1.4 + 250;
  // 2) 준비 신호 두 번
  for (let k = 0; k < 2; k++) toneAt(1760, (listenEnd - now + k * beat) / 1000, 0.05, 0.12, 'square');
  const sing = listenEnd + 2 * beat, last = beat * 1.5;
  S.muteUntil = sing - 40;
  S.pListenEnd = listenEnd; S.pSing = sing; S.pEnd = sing + (n - 1) * beat + last;
  S.pNotes = notes; S.pEval = null;
  S.pRes = notes.map(() => ({ f: 0, hit: 0, v: [] }));
  S.segs = notes.map((m, i) => ({ m, t0: sing + i * beat, t1: sing + i * beat + (i === n - 1 ? last : beat) }));
  S.ph = 'listen'; S.pSig = '';
  renderPat();
}
function patHalt() {
  clearTimeout(S.pTimer);
  S.pRun = false; S.ph = 'idle'; S.segs = []; S.pk = null;
}
function updatePat(m, now) {
  if (!S.pRun || S.ph === 'result' || S.ph === 'idle') return;
  const ph = now < S.pListenEnd ? 'listen' : now < S.pSing ? 'count' : now < S.pEnd ? 'sing' : 'result';
  S.ph = ph;
  if (ph === 'sing') {
    const i = S.segs.findIndex((s) => now >= s.t0 && now < s.t1);
    if (i >= 0) {
      const sg = S.segs[i], fr = (now - sg.t0) / (sg.t1 - sg.t0), r = S.pRes[i];
      // 음이 바뀌는 순간(앞 25%)은 빼고 채점
      if (fr >= 0.25 && fr <= 0.97) {
        r.f++;
        if (m != null) { const c = (m - sg.m) * 100; r.v.push(c); if (Math.abs(c) <= S.ptol) r.hit++; }
      }
    }
    const sig = 'sing' + i;
    if (sig !== S.pSig) { S.pSig = sig; S.pCur = i; renderPat(); }
  } else if (ph === 'result') finishSet();
  else if (ph !== S.pSig) { S.pSig = ph; renderPat(); }
}
function finishSet() {
  const med = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
  S.pEval = S.pRes.map((r) => ({ ok: r.f > 0 && r.hit / r.f >= 0.5, c: med(r.v), sung: r.v.length > 0 }));
  const good = S.pEval.filter((e) => e.ok).length, n = S.pEval.length;
  const acc = Math.round((good / n) * 100);
  const cs = S.pEval.filter((e) => e.c != null).map((e) => e.c);
  const avg = cs.length ? Math.round(cs.reduce((a, b) => a + b, 0) / cs.length) : null;
  S.pAcc = acc; S.pAvg = avg; S.pGood = good;
  S.pSess.sets++; S.pSess.acc += acc;
  const passed = acc >= 80;
  S.pPassed = passed;
  if (passed) {
    if (S.pSess.best == null || (S.pdir > 0 ? S.pk > S.pSess.best : S.pk < S.pSess.best)) S.pSess.best = S.pk;
    buzz(); flash('p-pat');
    const nk = clampM(S.pk + S.pdir);
    if (nk !== S.pk) {
      S.pTimer = setTimeout(() => { if (S.pRun && S.running && S.mode === 'pat') { S.pk = nk; patGo(); } }, 2200);
    }
  }
  S.ph = 'result';
  renderPat();
}
function renderPat() {
  chips('pid', S.pid); chips('pdir', S.pdir); chips('ptempo', S.ptempo); chips('ptol', S.ptol);
  $('pRoot').textContent = label(S.pRoot);
  const key = S.pk != null ? S.pk : S.pRoot;
  $('pKey').textContent = label(key) + ' 키';
  const notes = S.pNotes.length ? S.pNotes : pat().s.map((x) => key + x);
  const ph = S.pRun ? S.ph : 'idle';
  $('pPhase').textContent = { idle: '', listen: '듣는 중', count: '준비', sing: '부르는 중', result: '결과' }[ph] || '';
  let st = '';
  if (ph === 'idle') st = S.running ? '시작을 누르면 패턴을 먼저 들려줘요' : '시작을 누르면 마이크가 켜지고 패턴을 들려줘요';
  else if (ph === 'listen') st = '잘 들어 보세요';
  else if (ph === 'count') st = '딱 딱 — 다음에 따라 부르세요';
  else if (ph === 'sing') st = '따라 부르세요';
  else if (ph === 'result') {
    const a = S.pAvg == null ? '' : ` · 평균 ${S.pAvg > 0 ? '+' : ''}${S.pAvg}센트${Math.abs(S.pAvg) >= 10 ? (S.pAvg > 0 ? '(높게 부르는 편)' : '(낮게 부르는 편)') : ''}`;
    st = `${S.pAcc}% · ${notes.length}음 중 ${S.pGood}음 맞음${a}` + (S.pPassed ? ' → 다음 키로 넘어가요' : '');
  }
  $('pStatus').textContent = st;
  $('pStatus').className = ph === 'result' ? (S.pPassed ? 'ok' : 'off') : '';
  $('pNotes').innerHTML = notes.map((m, i) => {
    const e = S.pEval && S.pEval[i];
    let cls = 'nb', sub = '&nbsp;';
    if (e) { cls += e.ok ? ' good' : ' bad'; sub = e.c == null ? '안 들림' : `${e.c > 0 ? '+' : ''}${Math.round(e.c)}`; }
    else if (ph === 'sing' && i === S.pCur) cls += ' cur';
    return `<div class="${cls}">${P.noteName(m)}<small>${sub}</small></div>`;
  }).join('');
  const waiting = ph === 'result' && !S.pPassed;
  $('pGoBtn').hidden = S.pRun; $('pStopBtn').hidden = !S.pRun;
  $('pAgainBtn').hidden = !waiting; $('pNextBtn').hidden = !waiting;
  $('pGoBtn').textContent = '시작';
}

// ---------- 탭 ----------
document.querySelector('.tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  saveSession();
  S.mode = b.dataset.m;
  document.querySelectorAll('.tabs button').forEach((x) => x.setAttribute('aria-selected', String(x === b)));
  for (const k of ['free', 'hold', 'pat', 'scale', 'log']) $('p-' + k).hidden = k !== S.mode;
  S.hHeld = 0; S.sHeld = 0; S.sStep = 0; S.sMax = null;
  if (S.mode === 'log') renderLog();
  if (S.mode === 'scale' && S.running && S.auto) playTone(scaleTarget());
  renderHold(); renderScale(); renderPat(); render(S.cur); draw();
});

window.__kv = S; // 테스트용
renderHold(); renderScale(); renderPat(); render(null); draw();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
