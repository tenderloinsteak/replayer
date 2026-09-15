'use strict';

const $ = (id) => document.getElementById(id);

const SLIDERS = [
  { key: 'trendScale', label: '추세 강도', min: 0, max: 3, step: 0.05 },
  { key: 'volScale', label: '변동성', min: 0.2, max: 3, step: 0.05 },
  { key: 'kappaScale', label: '평균 회귀', min: 0, max: 2.5, step: 0.05 },
  { key: 'volumeScale', label: '거래량', min: 0.1, max: 3, step: 0.05 },
  { key: 'jumpScale', label: '점프 빈도', min: 0, max: 3, step: 0.05 },
  { key: 'momentum', label: '추세 관성', min: -0.35, max: 0.35, step: 0.01 },
  { key: 'gapProb', label: '갭 빈도', min: 0, max: 0.25, step: 0.005 },
  { key: 'gapVol', label: '갭 크기 %', min: 0, max: 3, step: 0.05 },
];

// 미시구조 레이어별 세부 계수 (def는 ENGINE_DEFAULTS에서 상속)
const ADV_SLIDERS = [
  { key: 'df', label: '공격 크기 꼬리 ν', min: 4, max: 30, step: 1 },
  { key: 'volXi', label: 'Vol-of-Vol ξ', min: 0, max: 0.2, step: 0.005 },
  { key: 'volTheta', label: '국면 기억 θ', min: 0.02, max: 0.25, step: 0.005 },
  { key: 'shockAlpha', label: '충격 반응 α', min: 0, max: 0.4, step: 0.01 },
  { key: 'levGamma', label: '레버리지 효과 γ', min: 0, max: 0.5, step: 0.01 },
  { key: 'jumpVolCoupling', label: '점프-변동성 결합', min: 0, max: 3, step: 0.05 },
  { key: 'jumpSelfExcite', label: '점프 자기여기', min: 0, max: 1.5, step: 0.05 },
  { key: 'depthTheta', label: '깊이 리필 속도 θ_d', min: 0.02, max: 0.5, step: 0.01 },
  { key: 'depthConsume', label: '깊이 소진 강도 ρ', min: 0, max: 0.3, step: 0.005 },
  { key: 'depthCasc', label: '하락 캐스케이드 소진', min: 0, max: 3, step: 0.05 },
  { key: 'depthXi', label: '깊이 국면 산포 ξ_d', min: 0, max: 0.4, step: 0.01 },
  { key: 'volDepthCoup', label: '변동성-깊이 결합', min: 0, max: 2, step: 0.05 },
  { key: 'obCoupling', label: '국면-플로우 결합', min: 0, max: 4, step: 0.1 },
  { key: 'execNoise', label: '체결 실행 노이즈', min: 0, max: 0.6, step: 0.02 },
  { key: 'cascVol', label: '스톱 캐스케이드 체결', min: 0, max: 2, step: 0.05 },
  { key: 'kappaSlow', label: '느린 평균회귀 (EMA20)', min: 0, max: 0.2, step: 0.005 },
];

/* 매크로: 여러 파라미터를 함께 움직이는 원클릭 프리셋
 * (기본값 × 배수 — 슬라이더 범위 내에서만 조정) */
const MACROS = {
  dynamic: { name: '역동적', mult: { volXi: 1.5, shockAlpha: 1.5, herdingK: 1.6, eventsPerVis: 1.3, whaleRate: 1.6, levGamma: 1.3, volDepthCoup: 1.3 } },
  smooth:  { name: '스무스', mult: { volXi: 0.6, herdingK: 0.5, execNoise: 0.6, memDecayVis: 0.5, shockAlpha: 0.7, whaleRate: 0.6 } },
  calm:    { name: '안정', mult: { volScale: 0.6, jumpScale: 0.5, whaleRate: 0.4, depthCasc: 0.6, volXi: 0.7, instXi: 0.7 } },
  shock:   { name: '충격적', mult: { jumpScale: 1.9, whaleRate: 2.0, depthCasc: 1.5, volXi: 1.4, whaleMax: 1.4, shockAlpha: 1.3 } },
};

const state = {
  scenarioId: SCENARIOS[0].id,
  phases: null, // 커스텀 편집 시 프리셋과 별개로 유지
  cfg: {},
  candles: [],
  tickPaths: [],
  playing: false,
  revealIdx: 0,
  lastFrame: 0,
  acc: 0,
  scrubbing: false,
};

const chart = new CandleChart($('chart'));
const recorder = new ChartRecorder();

/* ---------- UI 빌드 ---------- */

function drawPreview(cv, sc) {
  const ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  const { candles } = generateCandles({
    seed: 'pv_' + sc.id, basePrice: 100, bars: 60, timeframe: '15m',
    phases: normalizePhases(sc.phases),
  });
  let mn = Infinity, mx = -Infinity;
  for (const c of candles) { if (c.l < mn) mn = c.l; if (c.h > mx) mx = c.h; }
  ctx.clearRect(0, 0, W, H);
  const bw = W / candles.length;
  const y = (v) => H - ((v - mn) / (mx - mn || 1)) * (H - 6) - 3;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const col = c.c >= c.o ? '#089981' : '#f23645';
    const x = i * bw + bw / 2;
    ctx.strokeStyle = col;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, y(c.h)); ctx.lineTo(x, y(c.l));
    ctx.stroke();
    ctx.fillStyle = col;
    const top = Math.min(y(c.o), y(c.c));
    ctx.fillRect(
      x - Math.max(0.9, bw * 0.26), top,
      Math.max(1.5, bw * 0.52), Math.max(1, Math.abs(y(c.c) - y(c.o))),
    );
  }
}

function buildScenarioGrid() {
  const grid = $('scenario-grid');
  grid.innerHTML = '';
  for (const sc of SCENARIOS) {
    const btn = document.createElement('button');
    btn.className = 'scenario-btn';
    const pv = document.createElement('canvas');
    pv.className = 'pv';
    pv.width = 132; pv.height = 34;
    drawPreview(pv, sc);
    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.textContent = sc.name;
    btn.append(pv, nm);
    btn.dataset.id = sc.id;
    btn.addEventListener('click', () => selectScenario(sc.id));
    grid.appendChild(btn);
  }
}

function renderPhaseTimeline() {
  const el = $('phase-timeline');
  el.innerHTML = '';
  const total = state.phases.reduce((s, p) => s + p.bars, 0);
  for (const p of state.phases) {
    const seg = document.createElement('div');
    seg.className =
      'phase-seg ' + (p.drift > 0.02 ? 'up' : p.drift < -0.02 ? 'dn' : 'fl');
    seg.style.width = ((p.bars / total) * 100).toFixed(2) + '%';
    seg.style.opacity = (0.45 + Math.min(0.55, (p.vol || 1) / 3)).toFixed(2);
    seg.title = `${p.label} · ${p.bars}봉 | drift ${p.drift}% · vol ${p.vol}% · κ ${p.kappa ?? 0}${p.jumpProb ? ` · 점프 ${(p.jumpProb * 100).toFixed(1)}%` : ''}`;
    seg.textContent = p.label;
    seg.addEventListener('click', () => {
      const d = $('phase-json').closest('details');
      if (d) d.open = true;
      $('phase-json').scrollIntoView({ behavior: 'smooth', block: 'center' });
      $('phase-json').classList.add('flash');
      setTimeout(() => $('phase-json').classList.remove('flash'), 900);
      if (window.innerWidth <= 920) document.body.classList.remove('nav-open');
    });
    el.appendChild(seg);
  }
}

function selectScenario(id) {
  state.scenarioId = id;
  state.customPhases = false;
  const sc = SCENARIOS.find((s) => s.id === id);
  state.phases = normalizePhases(JSON.parse(JSON.stringify(sc.phases)));
  $('scenario-desc').textContent = `${sc.name} — ${sc.desc}`;
  $('phase-json').value = JSON.stringify(state.phases, null, 1);
  document.querySelectorAll('.scenario-btn').forEach((b) =>
    b.classList.toggle('active', b.dataset.id === id),
  );
  renderPhaseTimeline();
  regenerate();
  if (window.innerWidth <= 920) document.body.classList.remove('nav-open');
}

const SLIDER_ELS = {};

// 파라미터 기본값은 두 곳에 나뉘어 있다: ENGINE_DEFAULTS(generator.js)와
// OB_DEFAULTS(orderbook.js — LevelBook 자체 보정값). 슬라이더는 둘 다 참조해야
// 하며, 어느 쪽에도 없는 키는 엔진이 읽지 않으므로 UI에 두면 안 된다.
function paramDefault(key) {
  if (ENGINE_DEFAULTS[key] !== undefined) return ENGINE_DEFAULTS[key];
  if (typeof OB_DEFAULTS !== 'undefined' && OB_DEFAULTS[key] !== undefined) return OB_DEFAULTS[key];
  return 1;
}

function buildSliderRow(s, container) {
  const def = paramDefault(s.key);
  state.cfg[s.key] = def;
  const row = document.createElement('div');
  row.className = 'slider-row';
  row.innerHTML = `
    <div class="slider-head"><span>${s.label}</span><output>${def}</output></div>
    <input type="range" min="${s.min}" max="${s.max}" step="${s.step}" value="${def}" />`;
  const input = row.querySelector('input');
  const out = row.querySelector('output');
  input.addEventListener('input', () => {
    state.cfg[s.key] = Number(input.value);
    out.textContent = input.value;
    regenerate();
  });
  SLIDER_ELS[s.key] = { input, out };
  container.appendChild(row);
}

function buildSliders() {
  for (const s of SLIDERS) buildSliderRow(s, $('sliders'));
  for (const s of ADV_SLIDERS) buildSliderRow(s, $('adv-sliders'));
}

function setSlider(key, val) {
  const e = SLIDER_ELS[key];
  if (!e) return;
  state.cfg[key] = val;
  e.input.value = String(val);
  e.out.textContent = String(val);
}

/* ---------- 생성 ---------- */

function readConfig() {
  return {
    seed: $('seed').value || 'seed',
    basePrice: Math.max(0.0001, Number($('base-price').value) || 1000),
    bars: Math.min(2000, Math.max(30, Number($('bars').value) || 150)),
    timeframe: $('timeframe').value,
    phases: state.phases,
    ...state.cfg,
  };
}

function regenerate() {
  stopPlayback();
  const cfg = readConfig();
  const { candles, rets, barsPerYear, tickPaths, depthSnaps, meta } = generateCandles(cfg);
  state.candles = candles;
  state.tickPaths = tickPaths;
  chart.setDepthSnaps(depthSnaps);
  chart.setForming(null);
  chart.setData(candles, TIMEFRAMES[cfg.timeframe]);
  renderStats(computeStats(candles, rets, barsPerYear));
  const tl = $('timeline');
  tl.max = String(candles.length);
  tl.value = String(candles.length);

  // 배지 + 세션 저장 + 주소 갱신
  const sc = SCENARIOS.find((s) => s.id === state.scenarioId);
  $('badge-scenario').textContent = state.customPhases ? '커스텀' : (sc ? sc.name : '?');
  const tfSel = $('timeframe');
  $('badge-tf').textContent = tfSel.selectedOptions[0] ? tfSel.selectedOptions[0].text : cfg.timeframe;
  if (meta) {
    $('badge-base').textContent = meta.engine === 'lob-v5'
      ? `LOB · ${meta.eventsPerVis}ev`
      : 'engine';
    $('badge-base').classList.remove('hidden');
  }
  $('badge-zoom').classList.remove('hidden');
  updateZoomBadge();

  persistSession();
}

function updateZoomBadge() {
  const n = state.candles.length || 0;
  $('badge-zoom').textContent =
    n ? `보기 ${Math.round(chart.view.count)}/${n}봉` : '—';
}

/* ---------- 세션 저장 / 공유 ---------- */

const LS_KEY = 'replayer:last.v1';
const b64e = (o) => btoa(unescape(encodeURIComponent(JSON.stringify(o))));
const b64d = (s) => decodeURIComponent(escape(atob(s)));

function collectState() {
  const o = {
    s: state.scenarioId,
    seed: $('seed').value,
    b: Number($('bars').value),
    tf: $('timeframe').value,
    m: chart.markType,
    c: { ...state.cfg },
  };
  if (state.customPhases) o.ph = state.phases;
  return o;
}

function applyMarkType(t) {
  const v = t === 'line' ? 'line' : 'candle';
  chart.setMarkType(v);
  $('btn-mt-candle').classList.toggle('on', v === 'candle');
  $('btn-mt-line').classList.toggle('on', v === 'line');
}

function persistSession() {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(collectState()));
    // file:// 에서는 replaceState가 SecurityError — http(s)에서만 주소 갱신
    if (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
      const p = new URLSearchParams();
      p.set('c', b64e(collectState()));
      history.replaceState(null, '', '?' + p.toString());
    }
  } catch (e) { /* private mode 등 — 무시 */ }
}

function applyRestored(r) {
  if (!r) return;
  let touched = false;
  if (typeof r.seed === 'string') { $('seed').value = r.seed; touched = true; }
  if (Number.isFinite(r.b) && r.b >= 30 && r.b <= 2000) { $('bars').value = String(Math.round(r.b)); touched = true; }
  if (r.tf && TIMEFRAMES[r.tf]) { $('timeframe').value = r.tf; touched = true; }
  if (r.c && typeof r.c === 'object') {
    for (const k of Object.keys(r.c)) setSlider(k, r.c[k]);
    touched = true;
  }
  if (Array.isArray(r.ph) && r.ph.length) {
    state.phases = normalizePhases(JSON.parse(JSON.stringify(r.ph)));
    state.customPhases = true;
    $('phase-json').value = JSON.stringify(state.phases, null, 1);
    document.querySelectorAll('.scenario-btn').forEach((b) => b.classList.remove('active'));
    renderPhaseTimeline();
    touched = true;
  }
  if (r.m === 'line' || r.m === 'candle') applyMarkType(r.m);
  if (touched) regenerate();
}

function renderStats(st) {
  const dl = $('stats');
  if (!st) { dl.innerHTML = ''; return; }
  const pct = (x, digits = 2) => `${(x * 100).toFixed(digits)}%`;
  const cls = (x) => (x >= 0 ? 'pos' : 'neg');
  dl.innerHTML = `
    <dt>총 수익률</dt><dd class="${cls(st.totalReturn)}">${pct(st.totalReturn)}</dd>
    <dt>연율 변동성</dt><dd>${pct(st.annVol, 1)}</dd>
    <dt>최대 낙폭</dt><dd class="neg">${pct(st.maxDrawdown)}</dd>
    <dt>샤프(무위험 0)</dt><dd>${st.sharpe.toFixed(2)}</dd>
    <dt>최고가</dt><dd>${fmtPrice(st.high)}</dd>
    <dt>최저가</dt><dd>${fmtPrice(st.low)}</dd>`;
}

/* ---------- 재생 / 되감기 ---------- */

function setReveal(idx) {
  state.revealIdx = Math.min(state.candles.length, Math.max(1, idx));
  chart.setForming(null);
  chart.setReveal(state.revealIdx);
  syncScrubber();
}

function startPlayback(fromStart = true) {
  if (!state.candles.length) return;
  if (fromStart || state.revealIdx >= state.candles.length) {
    state.revealIdx = 1;
    chart.setReveal(1);
    syncScrubber();
  }
  state.playing = true;
  chart.locked = true;
  state.lastFrame = performance.now();
  state.acc = 0;
  $('btn-play').textContent = '일시정지';
  requestAnimationFrame(playLoop);
}

function stopPlayback() {
  state.playing = false;
  chart.locked = false;
  $('btn-play').textContent = '재생';
  chart.setForming(null);
}

function togglePlayback() {
  if (state.playing) stopPlayback();
  else startPlayback(false);
}

function finishPlayback() {
  stopPlayback();
  if (recorder.rec) stopRecording(); // 재생 끝나면 자동 녹화 종료
}

function playLoop(now) {
  if (!state.playing) return;
  const speed = Number($('speed').value);
  const dt = (now - state.lastFrame) / 1000;
  state.lastFrame = now;
  const total = state.candles.length;
  const tickMode = $('chk-ticks').checked;

  if (tickMode && state.revealIdx < total) {
    // 현재 바의 틱 경로를 1/speed초 동안 그린 뒤 캔들 확정
    state.acc += dt * speed;
    const prog = Math.max(0, Math.min(1, state.acc));
    chart.setForming(state.revealIdx, state.tickPaths[state.revealIdx], prog);
    if (state.acc >= 1) {
      state.acc = 0;
      state.revealIdx++;
      chart.setForming(null);
      chart.setReveal(state.revealIdx);
      syncScrubber();
      if (state.revealIdx >= total) { finishPlayback(); return; }
    }
  } else {
    state.acc += dt * speed;
    if (state.acc >= 1) {
      const add = Math.floor(state.acc);
      state.acc -= add;
      state.revealIdx = Math.min(total, state.revealIdx + add);
      chart.setReveal(state.revealIdx);
      if (state.revealIdx >= total) { finishPlayback(); return; }
    }
  }
  requestAnimationFrame(playLoop);
}

/* ---------- 타임라인 스크러버 ---------- */

function syncScrubber() {
  if (state.scrubbing) return;
  $('timeline').value = String(state.revealIdx);
}

/* ---------- 녹화 ---------- */

async function toggleRecord() {
  if (recorder.rec) {
    await stopRecording();
    return;
  }
  try {
    recorder.start($('chart'), 30);
    setRecordingUI(true);
    toast('녹화 시작 — 캔들이 처음부터 다시 그려집니다');
    startPlayback(true); // 녹화와 함께 처음부터 재생
  } catch (err) {
    toast(err.message);
  }
}

async function stopRecording() {
  setRecordingUI(false);
  stopPlayback();
  const blob = await recorder.stop();
  if (!blob || blob.size === 0) {
    toast('녹화된 데이터가 없습니다');
    return;
  }
  const ext = blob.type.includes('mp4') ? 'mp4' : 'webm';
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `replayer_${state.scenarioId}_${Date.now()}.${ext}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast(`녹화 저장 완료 (${(blob.size / 1024 / 1024).toFixed(1)} MB)`);
}

let recTimer = null;
function setRecordingUI(on) {
  $('btn-record').textContent = on ? '녹화 중지' : '녹화 시작';
  $('btn-record').classList.toggle('recording', on);
  $('rec-status').classList.toggle('hidden', !on);
  clearInterval(recTimer);
  if (on) {
    recTimer = setInterval(() => {
      const s = Math.floor(recorder.elapsedSec());
      $('rec-status').textContent = `REC ${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    }, 250);
  }
}

/* ---------- 내보내기 ---------- */

function exportCSV() {
  if (!state.candles.length) return;
  const rows = ['time,open,high,low,close,volume'];
  for (const c of state.candles) {
    rows.push(`${c.time},${c.o},${c.h},${c.l},${c.c},${c.v}`);
  }
  const blob = new Blob([rows.join('\n')], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `ohlcv_${state.scenarioId}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/* ---------- 페이즈 편집 ---------- */

function applyPhases() {
  try {
    const parsed = JSON.parse($('phase-json').value);
    if (!Array.isArray(parsed) || parsed.length === 0) throw new Error('배열 형식이어야 합니다');
    state.phases = normalizePhases(parsed);
    state.customPhases = true;
    document.querySelectorAll('.scenario-btn').forEach((b) => b.classList.remove('active'));
    renderPhaseTimeline();
    regenerate();
    toast('페이즈 적용 완료');
  } catch (e) {
    toast('JSON 오류: ' + e.message);
  }
}

/* ---------- 기타 ---------- */

let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
}

function fallbackCopy(text, done) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); done(); } catch (e) { toast('복사 실패 — 주소창을 확인하세요'); }
  ta.remove();
}

let helpOpen = false;
function openModal() {
  helpOpen = true;
  $('modal').classList.remove('hidden');
  syncBackdrop();
}
function closeModal() {
  if (!helpOpen) return;
  helpOpen = false;
  $('modal').classList.add('hidden');
  syncBackdrop();
}
function syncBackdrop() {
  $('backdrop').classList.toggle('hidden', !helpOpen && !document.body.classList.contains('nav-open'));
}

function bindControls() {
  $('btn-generate').addEventListener('click', regenerate);
  $('btn-play').addEventListener('click', () => togglePlayback());
  $('btn-record').addEventListener('click', toggleRecord);
  $('btn-csv').addEventListener('click', exportCSV);
  $('btn-apply-phases').addEventListener('click', applyPhases);
  $('btn-reset-phases').addEventListener('click', () => selectScenario(state.scenarioId));
  $('btn-dice').addEventListener('click', () => {
    $('seed').value = Math.random().toString(36).slice(2, 9);
    regenerate();
  });
  $('btn-start').addEventListener('click', () => { stopPlayback(); setReveal(1); });
  $('btn-step-back').addEventListener('click', () => { stopPlayback(); setReveal(state.revealIdx - 1); });
  $('btn-step-fwd').addEventListener('click', () => { stopPlayback(); setReveal(state.revealIdx + 1); });

  const tl = $('timeline');
  tl.addEventListener('pointerdown', () => { state.scrubbing = true; });
  window.addEventListener('pointerup', () => { state.scrubbing = false; });
  tl.addEventListener('input', () => {
    stopPlayback();
    setReveal(Number(tl.value));
  });

  $('speed').addEventListener('input', () => {
    $('speed-val').textContent = `${$('speed').value} bars/s`;
  });
  ['bars', 'base-price', 'timeframe'].forEach((id) => {
    $(id).addEventListener('change', regenerate);
  });

  window.addEventListener('keydown', (e) => {
    const tag = e.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') {
      if (e.key === 'Escape') closeModal();
      return;
    }
    if (e.code === 'Space') {
      e.preventDefault();
      togglePlayback();
    } else if (e.key === 'r' || e.key === 'R') {
      toggleRecord();
    } else if (e.key === 'ArrowLeft') {
      stopPlayback();
      setReveal(state.revealIdx - 1);
    } else if (e.key === 'ArrowRight') {
      stopPlayback();
      setReveal(state.revealIdx + 1);
    } else if (e.key === '?') {
      openModal();
    } else if (e.key === 'Escape') {
      closeModal();
      document.body.classList.remove('nav-open');
    }
  });

  /* 매크로 버튼 */
  document.querySelectorAll('.macro-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.macro;
      document.querySelectorAll('.macro-btn').forEach((b) =>
        b.classList.toggle('active', b === btn && id !== 'reset'),
      );
      if (id === 'reset') {
        // 슬라이더 없는 키(매크로가 직접 cfg에 쓴 값)도 함께 리셋
        for (const k of Object.keys(state.cfg)) {
          if (!SLIDER_ELS[k]) delete state.cfg[k];
        }
        for (const s of [...SLIDERS, ...ADV_SLIDERS]) setSlider(s.key, paramDefault(s.key));
      } else {
        const macro = MACROS[id];
        if (!macro) return;
        for (const [key, mult] of Object.entries(macro.mult)) {
          const base = paramDefault(key);
          const e = SLIDER_ELS[key];
          if (e) {
            const v = Math.max(Number(e.input.min), Math.min(Number(e.input.max), base * mult));
            setSlider(key, Number(v.toFixed(4)));
          } else if (ENGINE_DEFAULTS[key] !== undefined ||
                     (typeof OB_DEFAULTS !== 'undefined' && OB_DEFAULTS[key] !== undefined)) {
            // 슬라이더가 없어도 엔진이 읽는 키면 cfg에 직접 기록
            state.cfg[key] = Number((base * mult).toFixed(4));
          }
        }
      }
      regenerate();
      toast('매크로 적용: ' + (MACROS[id] ? MACROS[id].name : '기본값'));
    });
  });

  /* 헤더 액션 */
  $('btn-share').addEventListener('click', () => {
    const url = location.origin + location.pathname + '?' +
      new URLSearchParams([['c', b64e(collectState())]]).toString();
    const done = () => toast('공유 링크가 클립보드에 복사됐습니다');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(done, () => fallbackCopy(url, done));
    } else fallbackCopy(url, done);
  });

  $('btn-png').addEventListener('click', () => {
    chart.canvas.toBlob((b) => {
      if (!b) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = `replayer_${state.scenarioId}_${Date.now()}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
      toast('PNG 스냅샷 저장 완료');
    });
  });

  /* 모달 */
  $('btn-help').addEventListener('click', openModal);
  $('btn-modal-close').addEventListener('click', closeModal);
  $('backdrop').addEventListener('click', () => {
    closeModal();
    document.body.classList.remove('nav-open');
  });

  /* 드로어 */
  $('btn-nav').addEventListener('click', () => {
    document.body.classList.toggle('nav-open');
    syncBackdrop();
  });

  if (!recorder.supported) {
    $('btn-record').disabled = true;
    $('btn-record').title = '브라우저가 MediaRecorder를 지원하지 않습니다';
  }
}

function initFromURL() {
  const q = new URLSearchParams(location.search);
  let restored = null;

  // 복원 우선순위: URL c= > 개별 파라미터 > localStorage 세션
  if (q.has('c')) {
    try { restored = JSON.parse(b64d(q.get('c'))); } catch (e) { /* 무시 */ }
  } else if (!(q.has('scenario') || q.has('seed') || q.has('tf') || q.has('bars'))) {
    try { restored = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch (e) {}
  }

  if (restored && typeof restored === 'object') {
    if (!q.has('scenario') && typeof restored.s === 'string' &&
        SCENARIOS.some((s) => s.id === restored.s)) state.scenarioId = restored.s;
    if (typeof restored.seed === 'string') $('seed').value = restored.seed;
    if (Number.isFinite(restored.b) && restored.b >= 30) $('bars').value = String(Math.round(restored.b));
    if (typeof restored.tf === 'string' && TIMEFRAMES[restored.tf]) $('timeframe').value = restored.tf;
    if (restored.c && typeof restored.c === 'object') {
      for (const k of Object.keys(restored.c)) {
        if (SLIDERS.some((s) => s.key === k) || ADV_SLIDERS.some((s) => s.key === k)) state.cfg[k] = restored.c[k];
      }
    }
  }

  // 개별 파라미터는 최우선 덮어쓰기
  const sc = q.get('scenario');
  if (sc && SCENARIOS.some((s) => s.id === sc)) state.scenarioId = sc;
  const seed = q.get('seed');
  if (seed) $('seed').value = seed;
  const bars = Number(q.get('bars'));
  if (bars >= 30 && bars <= 2000) $('bars').value = String(bars);
  const tf = q.get('tf');
  if (tf && TIMEFRAMES[tf]) $('timeframe').value = tf;

  buildScenarioGrid();
  buildSliders();
  // URL/localStorage의 슬라이더 값을 DOM에 동기화
  if (restored && restored.c && typeof restored.c === 'object') {
    for (const k of Object.keys(restored.c)) setSlider(k, restored.c[k]);
  }
  bindControls();

  chart.onViewport = updateZoomBadge;

  /* 매물대 깊이 토글 */
  $('btn-depth').addEventListener('click', () => {
    const on = !chart.showDepth;
    chart.toggleDepth(on);
    $('btn-depth').classList.toggle('on2', on);
  });
  // 차트 타입 (URL mark= > 복원 > 기본)
  const mtQ = q.get('mark');
  const mtRestored = restored && restored.m === 'line' ? 'line' : null;
  applyMarkType(mtQ === 'line' ? 'line' : mtRestored === 'line' ? 'line' : 'candle');

  /* 타입 토글 바인딩 */
  $('btn-mt-candle').addEventListener('click', () => { applyMarkType('candle'); persistSession(); });
  $('btn-mt-line').addEventListener('click', () => { applyMarkType('line'); persistSession(); });

  selectScenario(state.scenarioId);

  // 커스텀 페이즈 복원 (프리셋 선택 이후 적용)
  if (restored && Array.isArray(restored.ph) && restored.ph.length) {
    applyRestored({ ph: restored.ph });
  }

  if (q.get('depth') === '1') {
    chart.toggleDepth(true);
    $('btn-depth').classList.add('on2');
  }
  if (q.get('autoplay') === '1') {
    requestAnimationFrame(() => requestAnimationFrame(() => startPlayback(true)));
  } else if (!localStorage.getItem('replayer.hinted')) {
    localStorage.setItem('replayer.hinted', '1');
    setTimeout(() => toast('Space 재생 · 휠 줌 · 드래그 팬 · ? 도움말'), 800);
  }
}

initFromURL();
