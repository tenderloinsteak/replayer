'use strict';

/*
 * ============================================================================
 * 가격 생성 엔진 v5 — 레벨 오더북 이벤트 시뮬레이션
 * ============================================================================
 *
 * [구조] 가시 바마다 LevelBook에서 E개의 주문 이벤트를 실행한다.
 *   시장가 워크(레벨 소진 → 가격 이동 · 체결량)와 지정가 리필이 캔들의
 *   O/H/L/C와 거래량을 "직접" 만든다. 베이스 스케일·브라운 브리지 없음 —
 *   틱 경로는 실제 이벤트 시퀀스다.
 *
 * [연동]
 *   - u (국면 컨트롤러, 자기표준화 zG) → 플로우 강도 m=e^{coupling·u}
 *   - phase drift/κ     → 방향 확률 바이어스 · 앵커 회귀 흐름
 *   - momentum          → 체결 방향 관성
 *   - 점프              → 스윕 버스트 (다중 레벨 소진 + 가격 점프)
 *   - 하락 캐스케이드    → 하락 워크 시 레벨당 소진 증폭 (레버리지 효과)
 *   - 고래/추격         → 대형 프린트 · 돌파 추격 유입
 *
 * [검증된 서명] √V 임팩트 법칙 · 참여 지속성 · 돌파 로컬 리프트 · 맥락 분산
 */

const SQRT_2PI_INV = Math.sqrt(2 / Math.PI);

// 뷰 타임프레임: 분 단위
const TIMEFRAMES = {
  '1m': 1, '3m': 3, '5m': 5, '10m': 10, '15m': 15, '30m': 30,
  '1h': 60, '2h': 120, '4h': 240,
  '1d': 1440, '4d': 5760, '1w': 10080, '1M': 43200, '1y': 525600,
};
function barsPerYearOf(tfKey) {
  return 525600 / TIMEFRAMES[tfKey];
}

const ENGINE_DEFAULTS = {
  seed: 'replayer',

  // Layer 1: 변동성 국면 컨트롤러 (가시 바 스케일)
  volScale: 1,
  volTheta: 0.06,
  volXi: 0.11,
  shockAlpha: 0.12,
  levGamma: 0.19,

  // Layer 2: 공격 주문 크기 분포
  df: 5,

  // Layer 3: 점프
  jumpScale: 1,
  jumpSizeScale: 1,
  jumpVolCoupling: 1.2,
  jumpSelfExcite: 0.35,
  jumpDecay: 0.7,

  // Layer 4: 피드백
  momentum: 0,
  kappaScale: 1,
  trendScale: 1,
  kappaSlow: 0,

  // Layer 5: 오더북 (레벨 장부 · 매물대 · 세력)
  eventsPerVis: 46,     // 가시 바당 이벤트 수
  memDecayVis: 0.03,    // 매물대 메모리 감쇠 (가시바당)
  memWeight: 0.15,      // 체결 → 매물대 누적 가중 (소진 쪽 재두꺼워짐 → 비대칭 완화)
  refillMemBias: 1.6,   // 리필 시 매물대 편향
  instTheta: 0.05,      // 세력 상태 평균회귀
  instXi: 0.15,         // 세력 미진 노이즈
  wInst: 0.55,          // 세력 → 방향 압력
  depthCasc: 2.0,       // 하락 레벨 캐스케이드 배율 (절반 재도입)
  obCoupling: 2.0,      // u→플로우 지수 배수
  obFlowMax: 10,        // 시장가 단발 최대 크기 (장부 소진 상한)
  herdingK: 0.70,       // 추격 유입 강도
  whaleRate: 0.004,     // 고래 프린트 빈도 (가시바당)
  whaleMax: 6,          // 고래 최대 배수
  cascVol: 2.6,         // 스톱 캐스케이드 체결 부스트
  execNoise: 0.18,      // 체결량 실행 노이즈

  // Layer 7: 마찰/출력
  volumeScale: 1,
  tickFactor: 0.055,     // 레벨 해상도 = 타깃 σ에 대한 비율 (캘리브레이션)
  gapProb: 0,
  gapVol: 0.5,
};

/* 페이즈 → 가시 바 파라미터 배열 (선형 vol 보간 포함) */
function expandPhasesVis(phases, nVisible) {
  const total = phases.reduce((s, p) => s + p.bars, 0);
  const A = {
    drift: new Float64Array(nVisible),
    vol: new Float64Array(nVisible),
    kappa: new Float64Array(nVisible),
    volBias: new Float64Array(nVisible),
    jumpProb: new Float64Array(nVisible),
    jumpSize: new Float64Array(nVisible),
  };
  let idx = 0;
  for (const p of phases) {
    const n = Math.max(1, Math.round(p.bars * (nVisible / total)));
    const vol0 = p.vol, vol1 = p.volEnd !== undefined ? p.volEnd : p.vol;
    for (let k = 0; k < n && idx < nVisible; k++, idx++) {
      const t = n > 1 ? k / (n - 1) : 0;
      A.drift[idx] = p.drift;
      A.vol[idx] = vol0 + (vol1 - vol0) * t;
      A.kappa[idx] = p.kappa || 0;
      A.volBias[idx] = p.volBias || 1;
      A.jumpProb[idx] = p.jumpProb || 0;
      A.jumpSize[idx] = p.jumpSize || 0;
    }
  }
  while (idx < nVisible) {
    A.drift[idx] = A.drift[idx - 1]; A.vol[idx] = A.vol[idx - 1];
    A.kappa[idx] = A.kappa[idx - 1]; A.volBias[idx] = A.volBias[idx - 1];
    A.jumpProb[idx] = A.jumpProb[idx - 1]; A.jumpSize[idx] = A.jumpSize[idx - 1];
    idx++;
  }
  return A;
}

// 표준화 Student-t
function studentT(rng, df) {
  let chi2 = 0;
  for (let i = 0; i < df; i++) {
    const g = rng.norm();
    chi2 += g * g;
  }
  return (rng.norm() / Math.sqrt(chi2 / df)) * Math.sqrt((df - 2) / df);
}

function tickOf(price) {
  if (price >= 10000) return 0.5;
  if (price >= 1000) return 0.1;
  if (price >= 100) return 0.01;
  if (price >= 1) return 0.001;
  return 0.00001;
}

/* 극값 보존 디시메이션 */
function decimateIndices(srcFrom, srcTo, maxPts) {
  const M = srcTo - srcFrom;
  if (M <= maxPts) {
    const idx = new Int32Array(M);
    for (let i = 0; i < M; i++) idx[i] = srcFrom + i;
    return idx;
  }
  const set = new Set();
  set.add(srcFrom);
  set.add(srcTo - 1);
  const inner = maxPts - 2;
  for (let k = 1; k <= inner; k++) {
    set.add(srcFrom + Math.round((k * (M - 1)) / inner));
  }
  return Int32Array.from(set).sort();
}

function generateCandles(cfg) {
  const P = Object.assign({}, ENGINE_DEFAULTS, cfg);
  const rng = new RNG(P.seed);

  const viewMin = TIMEFRAMES[P.timeframe] || 60;
  const nVisible = Math.max(30, Math.min(2000, P.bars | 0));

  /* Layer 1 계수 (가시 바 스케일) */
  const thetaU = Math.min(0.9, Math.max(0.01, P.volTheta));
  const xiU = P.volXi;
  const shockA = P.shockAlpha;
  const levG = P.levGamma;

  const df = Math.max(3, Math.min(60, Math.round(P.df)));

  const params = expandPhasesVis(P.phases, nVisible);

  /* 레벨 해상도: 타깃 σ에 대한 비율 (차트 내 상수) */
  let volMean = 0;
  for (let i = 0; i < nVisible; i++) volMean += params.vol[i];
  volMean /= nVisible;
  const sigmaAvg = (volMean * P.volScale) / 100;
  const tickPx = Math.max(1e-12, P.basePrice * sigmaAvg * P.tickFactor);

  const book = new LevelBook(P, rng, P.basePrice, tickPx);
  obWire(book, P);

  /* 상태 */
  let u = 0;
  let zEw = null;            // 자기표준화 EWMA(|r_prev|/σ_prev)
  let inst = 0;              // 세력 방향 압력
  let lnP = Math.log(P.basePrice);
  let anchor = lnP;
  let emaLnP = lnP;
  let excite = 0;
  let momState = 0;          // 체결 방향 EMA [-1,1]
  let pxAdj = 1;             // 드리프트/갭의 영구 누적 배수 (바 간 연속성)

  const startMs = Date.now() - nVisible * viewMin * 60000;
  const candles = new Array(nVisible);
  const rets = new Array(nVisible);
  const tickPaths = new Array(nVisible);
  const depthSnaps = new Array(nVisible);
  const evLvls = [];         // 이번 바의 체결 레벨 버퍼

  let __pSec = 'enter', __pT = Date.now(), __pBar = Date.now(), __pBarIdx = 0;
  const __mark = (name) => {
    const now = Date.now();
    if (now - __pT > 250) console.log(`  [PROF] bar${__pBarIdx} ${__pSec} +${now - __pT}ms`);
    __pSec = name; __pT = now;
  };

  for (let i = 0; i < nVisible; i++) {
    __pBarIdx = i; __pBar = Date.now(); __pSec = 'head'; __pT = Date.now();
    const sigmaVis = (params.vol[i] * P.volScale) / 100;
    const driftVis = (params.drift[i] * P.trendScale) / 100;
    const devZ = (lnP - anchor) / Math.max(sigmaVis, 1e-9);
    const driftZ = driftVis / Math.max(sigmaVis, 1e-9);

    /* ---- Layer 1: 국면 갱신 (자기표준화 zG — 스케일 무관 반응) ---- */
    if (i > 0) {
      const rawZ = rets[i - 1]; // 직전 봉 실현 로그수익률
      const std = rawZ / Math.max(sigmaVis * Math.exp(u), 1e-9);
      if (zEw === null) zEw = Math.abs(std);
      const zN = (std / Math.max(zEw, 1e-9)) * SQRT_2PI_INV;
      zEw = 0.93 * zEw + 0.07 * Math.abs(std);
      u =
        (1 - thetaU) * u +
        xiU * rng.norm() +
        shockA * (Math.abs(zN) - SQRT_2PI_INV) +
        levG * (Math.max(0, -zN) - SQRT_2PI_INV / 2);
      u = Math.max(-1.6, Math.min(2.2, u));
    }

    __mark('L1');
    /* ---- 세력 상태: 추세 연동 결정형 + 약한 노이즈 ----
     * 자유 AR 노이즈는 수 바 방향 런을 만들어 선형 자기상관을 과다 발생
     * 시킨다 (격리 실험으로 확인). 세력은 추세(드리프트)를 보고 진입하는
     * 것이 경제적으로도 올바르다 — 누군가 이겼을 때 따라온다. */
    const instTarget = 1.2 * Math.tanh(driftZ * 1.5);
    inst += P.instTheta * (instTarget - inst) + P.instXi * 0.35 * rng.norm();
    inst = Math.max(-2, Math.min(2, inst));

    __mark('세력');
    /* ---- 방향 확률 ---- */
    const pUp = Math.max(0.06, Math.min(0.94,
      0.5 + 0.32 * Math.tanh(1.5 * (driftZ * 0.8 + P.wInst * inst * 0.6 +
        P.momentum * 4 * momState - P.kappaScale * params.kappa[i] * devZ))));

    __mark('확률');
    /* ---- 점프: 스윕 버스트 ---- */
    let jumpMult = 1;
    let jumpR = 0;
    if (params.jumpProb[i] > 0) {
      excite *= Math.pow(P.jumpDecay, 1);
      const lambda =
        params.jumpProb[i] * P.jumpScale *
        (1 + P.jumpVolCoupling * Math.max(0, u)) *
        (1 + P.jumpSelfExcite * excite);
      if (rng.next() < Math.min(0.9, lambda)) {
        excite += 1;
        const dirJ =
          driftVis > 0 ? (rng.next() < 0.7 ? 1 : -1)
          : driftVis < 0 ? (rng.next() < 0.7 ? -1 : 1)
          : (rng.next() < 0.5 ? -1 : 1);
        jumpMult = 1 + Math.min(10, params.jumpSize[i] * P.jumpSizeScale * 15);
        jumpR = dirJ * params.jumpSize[i] * P.jumpSizeScale * 0.5 *
          (0.4 + 0.9 * Math.abs(rng.norm()));
      }
    }

    /* ---- 오더북 이벤트 실행 ---- */
    const m = Math.exp(P.obCoupling * u);
    const chaseK = 1 + P.herdingK * Math.min(2.5, book.chase);
    const pUpEff = Math.max(0.05, Math.min(0.95,
      pUp + (rng.next() - 0.5) * 0.04));
    const pMkt = Math.max(0.15, Math.min(0.85,
      0.42 + 0.17 * u + 0.13 * Math.min(2.5, book.chase)));
    const nEv = Math.max(3, Math.round(P.eventsPerVis * (jumpMult > 1 ? jumpMult * 0.6 + 0.4 : 1)));

    __mark('점프');
    book.beginBar();
    evLvls.length = 0;
    let filledSum = 0;
    let firstLvl = null;
    let lastLvl = book.midLvl;
    let maxL = -Infinity;
    let minL = Infinity;

    for (let e = 0; e < nEv; e++) {
      const dir = rng.next() < pUpEff ? 1 : -1;
      const isMkt = rng.next() < pMkt;
      if (!isMkt) { book.refill(devZ); continue; }

      // 스윕퍼는 장부를 보고 크기를 정한다: 두꺼운 터치=대형 주문, 박한 터치=소형
      const depthFac = Math.max(0.6, Math.min(2.8,
        book.touchDepth(dir) / Math.max(book.refillBase * 0.8, 1)));
      // 시장가 주문 크기 상한: 장부 잔량 규모의 물리적 한계 반영 (고래 포함)
      let sz = book.refillBase * 0.09 * m * depthFac *
        (0.35 + Math.abs(studentT(rng, df))) * chaseK * jumpMult;
      if (rng.next() < P.whaleRate) sz *= 2 + rng.next() * P.whaleMax;
      sz = Math.min(sz, P.obFlowMax);
      // 하락 레벨 캐스케이드: 걸을수록 증폭
      const out = book.walk(dir, sz);
      evLvls.push(out.lvl);
      if (firstLvl === null) firstLvl = out.lvl;
      lastLvl = out.lvl;
      if (out.lvl > maxL) maxL = out.lvl;
      if (out.lvl < minL) minL = out.lvl;
      filledSum += out.filled;
    }
    if (firstLvl === null) { firstLvl = lastLvl; }
    book.midLvl = lastLvl;
    // 추격 상태: '자기표준화' — 활동 EWMA 대비 이탈만 추적 (틱 수준 무관)
    const nfBar = filledSum / Math.max(1, nEv);
    if (book.chaseBase === undefined) book.chaseBase = nfBar || 1;
    const surprise = Math.min(2.5, Math.max(0, nfBar / Math.max(book.chaseBase, 1e-9) - 1));
    book.chase = 0.93 * book.chase + 0.07 * surprise;
    book.chaseBase = 0.97 * book.chaseBase + 0.03 * nfBar;

    book.symmetricFloor();
    __mark('이벤트');
    /* ---- 레벨 → 가격 (pxAdj: 드리프트/갭의 영구 누적 배수) ----
     * 장부는 원시 레벨 공간, pxAdj가 관측 가격을 스케일 — 매 바 리셋하면
     * 드리프트가 바 사이에 누적되지 않는다 (검증으로 확인된 실패 모드). */
    const lv2p = (lv) => Math.max(0.5, Math.max(lv, 0) + 0.5) * tickPx * pxAdj;
    let o = lv2p(firstLvl);
    let h = Math.max(o, lv2p(maxL) + tickPx * pxAdj * 0.5);
    let l = Math.max(tickPx * 0.1, lv2p(minL) - tickPx * pxAdj * 0.5);
    let c = lv2p(lastLvl);

    /* ---- 갭: 장부 원시 레벨을 이동해 다음 바의 시가를 점프시킨다 ----
     * pxAdj에 gapR을 넣으면 이중 적용(pxAdj 배수 + 레벨 이동)되고,
     * 이미 확정된 이번 바의 종가를 소급 수정하게 되므로 넣지 않는다.
     * 레벨 이동만으로 다음 바 시가가 ~gapR 갭을 띄우며, 구 가격대에는
     * 장부 메모리가 없어 매물대가 공란으로 남는다. */
    let gapR = 0;
    if (i > 0 && P.gapProb > 0 && rng.next() < P.gapProb) {
      gapR = (rng.next() < 0.5 ? -1 : 1) * (P.gapVol / 100) * (0.3 + rng.next());
      book.midLvl += gapR / Math.max(sigmaAvg * P.tickFactor, 1e-9);
    }

    {
      const snap = book.snapshot(20);
      const prices = new Float32Array(snap.q.length);
      for (let k = 0; k < snap.q.length; k++) {
        prices[k] = (snap.mid + (k - snap.half) + 0.5) * tickPx * pxAdj;
      }
      depthSnaps[i] = { p: prices, q: snap.q, m: snap.m };
    }

    /* ---- 드리프트/회귀 → pxAdj 누적 ---- */
    anchor += driftVis;
    emaLnP += (lnP - emaLnP) * (1 - Math.pow(1 - 0.1, 1));
    const rDrift =
      driftVis -
      (params.kappa[i] * P.kappaScale) * (Math.log(Math.max(c, tickPx)) - anchor) -
      P.kappaSlow * (lnP - emaLnP);
    pxAdj *= Math.exp(rDrift);
    o = lv2p(firstLvl);
    h = Math.max(o, lv2p(maxL) + tickPx * pxAdj * 0.5);
    l = Math.max(tickPx * 0.1, lv2p(minL) - tickPx * pxAdj * 0.5);
    c = lv2p(lastLvl);

    __mark('가격');
    /* 거래량 — 실제 체결량 (내생)
     *  + 스톱 캐스케이드: 봉 이동이 타깃 σ를 넘으면 스탑이 연쇄 발동해
     *    과잉 이동량에 비례해 체결량이 폭증 (돌파 물량 분출의 주 경로) */
    const overshoot = Math.max(0,
      Math.abs(Math.log(c / Math.max(o, tickPx * 0.1))) / Math.max(sigmaVis, 1e-9) - 1);
    const volume = Math.max(1, Math.round(
      filledSum * 33 * params.volBias[i] * P.volumeScale *
      Math.exp(P.execNoise * rng.norm()) *
      (1 + 0.7 * P.cascVol * overshoot) *
      (1 + Math.abs(jumpR) / Math.max(sigmaVis, 1e-9)),
    ));

    __mark('볼륨');
    candles[i] = {
      time: Math.floor(startMs / 1000) + i * viewMin * 60,
      o: Number(o.toFixed(6)), h: Number(h.toFixed(6)),
      l: Number(l.toFixed(6)), c: Number(c.toFixed(6)), v: volume,
    };
    __mark('할당');
    rets[i] = i === 0 ? 0 : Math.log(candles[i].c / candles[i - 1].c);

    __mark('틱경로');
    lnP = Math.log(c);
    momState = 0.78 * momState + 0.22 * Math.sign(c - o);

    /* 틱 경로: 이벤트 레벨 → 가격 디시메이션 */
    const idxs = decimateIndices(0, evLvls.length || 1, 48);
    const tp = new Float32Array(Math.max(2, idxs.length));
    if (evLvls.length === 0) { tp[0] = o; tp[1] = c; }
    else {
      for (let k = 0; k < idxs.length; k++) tp[k] = lv2p(evLvls[idxs[k]]);
    }
    tickPaths[i] = tp;
  }

  return {
    candles, rets,
    barsPerYear: barsPerYearOf(P.timeframe),
    tickPaths,
    depthSnaps,
    meta: { engine: 'lob-v5', eventsPerVis: P.eventsPerVis },
  };
}

/* LevelBook에 엔진 파라미터 주입 (orderbook.js 의존 최소화용) */
function obWire(book, P) {
  book.herdingK = P.herdingK;
  book.eventsPerVisCfg = P.eventsPerVis;
}

function computeStats(candles, rets, barsPerYear) {
  if (!candles.length) return null;
  const first = candles[0].o;
  const last = candles[candles.length - 1].c;
  let hi = -Infinity;
  let lo = Infinity;
  for (const cd of candles) {
    if (cd.h > hi) hi = cd.h;
    if (cd.l < lo) lo = cd.l;
  }
  let peak = first;
  let maxDD = 0;
  for (const cd of candles) {
    if (cd.c > peak) peak = cd.c;
    const dd = (cd.c - peak) / peak;
    if (dd < maxDD) maxDD = dd;
  }
  let sum = 0, sumSq = 0;
  for (const r of rets) { sum += r; sumSq += r * r; }
  const mean = sum / Math.max(1, rets.length);
  const variance = sumSq / Math.max(1, rets.length - 1) - mean * mean;
  const annVol = variance > 0 ? Math.sqrt(variance) * Math.sqrt(barsPerYear) : 0;
  return {
    totalReturn: (last - first) / first,
    high: hi, low: lo, maxDrawdown: maxDD, annVol,
    sharpe: annVol > 0 ? (mean * barsPerYear) / annVol : 0,
  };
}
