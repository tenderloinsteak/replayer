'use strict';

/*
 * 스타일라이즈드 팩트 측정 라이브러리
 * 생성된 OHLCV가 실제 시장의 통계적 성질을 재현하는지 정량화한다.
 */

function sMean(x) {
  return x.reduce((a, b) => a + b, 0) / x.length;
}

function sSd(x) {
  const m = sMean(x);
  return Math.sqrt(x.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, x.length - 1));
}

// 왜도 / 초과첨도 (표본 모멘트)
function sMoments(x) {
  const n = x.length;
  const m = sMean(x);
  const sd = sSd(x);
  if (sd === 0) return { mean: m, sd: 0, skew: 0, exKurt: 0 };
  let s3 = 0;
  let s4 = 0;
  for (const v of x) {
    const d = (v - m) / sd;
    s3 += d ** 3;
    s4 += d ** 4;
  }
  return { mean: m, sd, skew: s3 / n, exKurt: s4 / n - 3 };
}

function pearson(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 3) return NaN;
  const ma = sMean(a.slice(0, n));
  const mb = sMean(b.slice(0, n));
  let num = 0;
  let da = 0;
  let dbv = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    num += x * y;
    da += x * x;
    dbv += y * y;
  }
  return num / Math.sqrt(da * dbv || 1e-12);
}

function acf(x, lag) {
  const n = x.length;
  if (n <= lag + 2) return NaN;
  const m = sMean(x);
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) den += (x[i] - m) ** 2;
  for (let i = lag; i < n; i++) num += (x[i] - m) * (x[i - lag] - m);
  return num / (den || 1e-12);
}

/* OLS 기울기: y = a + b·x */
function olsSlope(x, y) {
  const n = Math.min(x.length, y.length);
  if (n < 8) return NaN;
  const mx = sMean(x.slice(0, n));
  const my = sMean(y.slice(0, n));
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (x[i] - mx) * (y[i] - my);
    den += (x[i] - mx) ** 2;
  }
  return den > 1e-12 ? num / den : NaN;
}

// 결정론적 Fisher-Yates (재현 가능한 셔플)
function seededShuffle(arr, seedNum) {
  const rng = new RNG(seedNum);
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/*
 * OHLCV 스타일라이즈드 팩트 묶음
 */
function ohlcFacts(candles, opts) {
  const o = Object.assign({ shuffleSeed: 12345 }, opts);
  const rets = [];
  for (let i = 1; i < candles.length; i++) {
    rets.push(Math.log(candles[i].c / candles[i - 1].c));
  }
  const absR = rets.map(Math.abs);
  const vols = candles.slice(1).map((c) => c.v);

  // 변동성 클러스터링: |r|의 자기상관 vs 원 수익률 자기상관
  const ac1r = acf(rets, 1);
  const ac1abs = acf(absR, 1);
  const ac5abs = acf(absR, 5);

  // 레버리지 효과: r_t 와 다음 절대수익률의 상관 (음수 기대)
  const levProxy = pearson(rets.slice(0, -1), absR.slice(1));

  // MDH: 거래량-변동성 상관
  const volRetCorr = pearson(vols, absR);
  const ranges = [];
  for (let i = 1; i < candles.length; i++) {
    ranges.push((candles[i].h - candles[i].l) / candles[i].o);
  }
  const volRangeCorr = pearson(vols.slice(0, ranges.length), ranges);

  // 클러스터링 유의성 벤치마크: 셔플한 |r|의 AC1 (무상관 기준선)
  const shuffledAbs = seededShuffle(absR, o.shuffleSeed).slice(0, Math.min(400, absR.length));
  const ac1absShuffled = acf(shuffledAbs, 1);

  // 캔들 해부학
  let bodySum = 0;
  let upWick = 0;
  let dnWick = 0;
  let upCount = 0;
  let upWickUp = 0;
  let dnWickUp = 0;
  let upWickDn = 0;
  let dnWickDn = 0;
  for (const c of candles) {
    const range = c.h - c.l || 1e-9;
    const body = Math.abs(c.c - c.o);
    bodySum += body / range;
    upWick += (c.h - Math.max(c.o, c.c)) / range;
    dnWick += (Math.min(c.o, c.c) - c.l) / range;
    if (c.c >= c.o) {
      upCount++;
      upWickUp += (c.h - c.c) / range;
      dnWickUp += (c.o - c.l) / range;
    } else {
      upWickDn += (c.h - c.o) / range;
      dnWickDn += (c.c - c.l) / range;
    }
  }
  const nC = candles.length;

  // 연속 상승/하락 run 최대 길이
  let maxUpRun = 0;
  let maxDnRun = 0;
  let cur = 0;
  let dir = 0;
  for (const c of candles) {
    const d = Math.sign(c.c - c.o);
    if (d === dir && d !== 0) cur++;
    else {
      if (dir > 0) maxUpRun = Math.max(maxUpRun, cur);
      if (dir < 0) maxDnRun = Math.max(maxDnRun, cur);
      dir = d;
      cur = 1;
    }
  }
  if (dir > 0) maxUpRun = Math.max(maxUpRun, cur);
  if (dir < 0) maxDnRun = Math.max(maxDnRun, cur);

  const mom = sMoments(rets);

  // 볼륨 맥락 지표
  const lvols = vols.map((v) => Math.log(Math.max(1, v)));
  const volAC1 = acf(lvols, 1);

  // 건조 돌파 로컬 리프트: 6봉 이상 조용(range<ATR·0.95)하다 range>ATR·1.4로
  // 터진 봉의 logV − 직전 10봉 평균 logV. 양수면 "돌파 시 물량 유입" 존재.
  let quiet = 0;
  const liftLocal = [];
  let aEW = null;
  for (let i = 1; i < candles.length; i++) {
    const rg = ranges[i - 1];
    aEW = aEW === null ? rg : aEW * 0.94 + rg * 0.06;
    if (rg < aEW * 0.95) quiet++;
    else {
      const isExp = rg > aEW * 1.4 && quiet >= 6;
      if (isExp && i >= 11 && Number.isFinite(lvols[i - 1])) {
        liftLocal.push(lvols[i - 1] - sMean(lvols.slice(i - 11, i - 1)));
      }
      quiet = 0;
    }
  }
  const breakoutLocalLift = liftLocal.length ? sMean(liftLocal) : NaN;

  // √V 임팩트 법칙: log|r| = a + b·log V — 오더북 인과의 핵심 서명 (b≈0.5)
  const impactSlope = olsSlope(lvols, absR.map((x) => Math.log(Math.max(1e-12, x))));

  // 맥락 분산: 큰 움직임(|r| 상위 절반)에서 √V 법칙 잔차의 sd —
  // 같은 크기의 움직임이라도 물량 성격(얇은 매물 ↔ 물량 동반)이 다양함을 정량화
  const bS = Number.isFinite(impactSlope) ? impactSlope : 0.5;
  const aIc = sMean(absR.map((x) => Math.log(Math.max(1e-12, x)))) - bS * sMean(lvols);
  const sortedAbs = [...absR].sort((x, y) => x - y);
  const medAbsR = sortedAbs[Math.floor(sortedAbs.length / 2)] || 0;
  const ctxResid = [];
  for (let i = 0; i < absR.length; i++) {
    if (absR[i] > medAbsR && lvols[i] !== undefined) {
      ctxResid.push(Math.log(Math.max(1e-12, absR[i])) - (aIc + bS * lvols[i]));
    }
  }
  const volContextSpread = sSd(ctxResid);

  return {
    n: rets.length,
    totalReturn: rets.reduce((a, b) => a + b, 0),
    skew: mom.skew,
    exKurt: mom.exKurt,
    ac1r,
    ac1abs,
    ac5abs,
    acRatio: Math.abs(ac1abs) / Math.max(1e-9, Math.abs(ac1absShuffled)),
    leverage: levProxy,
    volRetCorr,
    volRangeCorr,
    bodyRange: bodySum / nC,
    upWickFrac: upWick / nC,
    dnWickFrac: dnWick / nC,
    upWickAsym: upCount ? upWickUp / upCount - upWickDn / (nC - upCount) : 0,
    pctUp: upCount / nC,
    maxUpRun,
    maxDnRun,
    volAC1,
    breakoutLocalLift,
    volContextSpread,
    impactSlope,
  };
}
