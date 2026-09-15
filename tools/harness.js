'use strict';

/*
 * 몬테카를로 검증 하네스 v2 — 멀티 타임프레임
 * validate.js가 src/*.js와 이 파일을 하나의 컨텍스트로 합쳐 실행한다.
 * 전역: RNG, generateCandles, computeStats, ENGINE_DEFAULTS, SCENARIOS,
 *       normalizePhases, ohlcFacts, sMean, sSd
 *
 * [검증 체계]
 *  A. 참조 TF(1h) 스타일라이즈드 팩트 7종
 *  B. TF 스윕 (5m~1w):
 *     - TF별 팩트 (고TF는 집계로 인해 임계값 완화)
 *     - TF 간 연율 변동성 일관성 (같은 자산 → 동일해야)
 *     - 집계 가우시안성 (저TF 첨도 > 고TF 첨도)
 *  C. 시나리오 의도 (여러 TF에서 모양 보존)
 */

function mcRun(scenarioId, runs, bars, overrides) {
  const sc = SCENARIOS.find((s) => s.id === scenarioId);
  const METRICS = [
    'totalReturn', 'maxDrawdown', 'annVol',
    'skew', 'exKurt', 'ac1r', 'ac1abs', 'acRatio',
    'leverage', 'volRetCorr', 'volRangeCorr',
    'bodyRange', 'pctUp', 'volAC1', 'breakoutLocalLift', 'volContextSpread', 'impactSlope',
  ];
  const acc = {};
  for (const k of METRICS) acc[k] = [];
  let invariantFail = 0;

  for (let i = 0; i < runs; i++) {
    const { candles, rets, barsPerYear } = generateCandles(
      Object.assign(
        { seed: `mc_${scenarioId}_${i}`, basePrice: 1000, bars, timeframe: '1h' },
        overrides || {},
        { phases: normalizePhases(sc.phases) },
      ),
    );

    let prevT = -Infinity;
    let ok = true;
    for (const c of candles) {
      if (
        !(c.h >= Math.max(c.o, c.c) - 1e-9 &&
          c.l <= Math.min(c.o, c.c) + 1e-9 &&
          c.h >= c.l && c.v >= 1 && c.o > 0 && c.l > 0 && c.time > prevT)
      ) { ok = false; break; }
      prevT = c.time;
    }
    if (!ok) invariantFail++;

    const st = computeStats(candles, rets, barsPerYear);
    const f = ohlcFacts(candles);
    acc.totalReturn.push(st.totalReturn);
    acc.maxDrawdown.push(st.maxDrawdown);
    acc.annVol.push(st.annVol);
    for (const k of METRICS.slice(3)) {
      if (Number.isFinite(f[k])) acc[k].push(f[k]);
    }
  }

  const out = {};
  for (const k of METRICS) out[k] = { mean: sMean(acc[k]), sd: sSd(acc[k]) };
  return { metrics: out, invariantFail };
}

// TF별 팩트 임계값
// - micro(5m/15m): 샘플 150봉이 변동성 국면 수 적음 → 혼합 통계량 추정 분산 큼
// - high(1d+): 집계로 첨도·클러스터링 희석
const FACT_TIERS = {
  micro: { exKurt: 0.25, ac1abs: 0.05, acRatio: 2, lev: 0.02, volRet: 0.25 },
  intraday: { exKurt: 0.45, ac1abs: 0.08, acRatio: 2.5, lev: -0.005, volRet: 0.25 },
  high: { exKurt: 0.10, ac1abs: 0.04, acRatio: 1.8, lev: 0.02, volRet: 0.20 },
};
const SWEEP_TFS = ['5m', '15m', '1h', '4h', '1d', '1w'];
const tierOf = (tf) => {
  const m = TIMEFRAMES[tf];
  if (m >= 1440) return 'high';
  if (m <= 15) return 'micro';
  return 'intraday';
};

// ---- A. 참조 TF 팩트 ----

function checkFacts(report, verbose) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  const blend = (key) =>
    (report.range['1h'].metrics[key].mean + report.random['1h'].metrics[key].mean) / 2;

  const exKurt = blend('exKurt');
  add('두꺼운 꼬리: 초과첨도 > 1', exKurt > 1, `exKurt=${exKurt.toFixed(2)}`);

  const ac1rRnd = report.random['1h'].metrics.ac1r.mean;
  const ac1rRng = report.range['1h'].metrics.ac1r.mean;
  add('효율성(랜덤): |AC1(r)| < 0.10', Math.abs(ac1rRnd) < 0.10, `AC1(r)=${ac1rRnd.toFixed(3)}`);
  add('박스권 회귀: -0.55 < AC1(r) < 0.10', ac1rRng > -0.55 && ac1rRng < 0.10, `AC1(r)=${ac1rRng.toFixed(3)}`);

  const ac1abs = blend('ac1abs');
  const acRatio = blend('acRatio');
  add(
    '변동성 클러스터링: AC1(|r|)>0.12 및 셔플 기준선 3배',
    ac1abs > 0.12 && acRatio > 3,
    `AC1(|r|)=${ac1abs.toFixed(3)}, x셔플=${acRatio.toFixed(1)}`,
  );

  const lev = blend('leverage');
  add('레버리지 효과: corr(r_t, |r_(t+1)|) < -0.01', lev < -0.01, `lev=${lev.toFixed(3)}`);

  const vr = blend('volRetCorr');
  const vg = blend('volRangeCorr');
  add('MDH 거래량 상관: corr(V,|r|)>0.25, corr(V,range)>0.25', vr > 0.25 && vg > 0.25, `${vr.toFixed(2)} / ${vg.toFixed(2)}`);

  const body = blend('bodyRange');
  add('바디/레인지 비율 현실적 (0.40~0.80)', body > 0.4 && body < 0.8, `body/range=${body.toFixed(2)}`);

  const pctUp = blend('pctUp');
  add('상승 캔들 비율 균형 (0.42~0.58)', pctUp > 0.42 && pctUp < 0.58, `pctUp=${pctUp.toFixed(2)}`);

  const vac1 = blend('volAC1');
  add('참여 지속성: 볼륨 AC1 > 0.12', vac1 > 0.12, `volAC1=${vac1.toFixed(3)}`);

  const ll = blend('breakoutLocalLift');
  add('돌파 시 로컬 물량 리프트 > 0.10 (직전 10봉 대비)', ll > 0.10, `localLift=${ll.toFixed(2)} log단위`);

  const vcs = blend('volContextSpread');
  add('물량 성격 다양성: 맥락 잔차 sd > 0.35', vcs > 0.35, `spread=${vcs.toFixed(2)} log단위`);

  const slope = blend('impactSlope');
  add('√V 임팩트 법칙: log|r|~logV 기울기 0.30~0.80', slope > 0.3 && slope < 0.8, `slope=${slope.toFixed(2)} (이론 0.5)`);

  if (verbose) {
    for (const c of checks) console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}   [${c.detail}]`);
  }
  return checks;
}

// ---- B. TF 스윕 ----

function checkTimeframes(report, verbose) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });

  // B1. TF별 팩트 (range/random 평균)
  let tfFails = [];
  for (const tf of SWEEP_TFS) {
    const t = FACT_TIERS[tierOf(tf)];
    for (const sid of ['range', 'random']) {
      const m = report[sid][tf].metrics;
      // 레짐 조정: 저변동 박스권은 꼬리가 얇고 레버리지가 희석된다 (κ 회귀 지배)
      const kurtThr = sid === 'range' ? Math.max(0.30, t.exKurt - 0.35) : t.exKurt;
      const levThr = sid === 'range' ? 0.005 : t.lev;
      const ac1absThr = sid === 'random' ? 0.065 : t.ac1abs;
      const bad = [];
      if (!(m.exKurt.mean > kurtThr)) bad.push(`kurt=${m.exKurt.mean.toFixed(2)}`);
      if (!(m.ac1abs.mean > ac1absThr)) bad.push(`AC1|r|=${m.ac1abs.mean.toFixed(3)}`);
      if (!(m.acRatio.mean > t.acRatio)) bad.push(`ratio=${m.acRatio.mean.toFixed(1)}`);
      if (!(m.leverage.mean < levThr)) bad.push(`lev=${m.leverage.mean.toFixed(3)}`);
      if (!(m.volRetCorr.mean > t.volRet)) bad.push(`V~|r|=${m.volRetCorr.mean.toFixed(2)}`);
      if (bad.length) tfFails.push(`${sid}@${tf}: ${bad.join(',')}`);
      if (verbose && !bad.length) console.log(`  PASS  ${sid}@${tf.padEnd(3)} kurt=${m.exKurt.mean.toFixed(2)} AC1|r|=${m.ac1abs.mean.toFixed(3)} lev=${m.leverage.mean.toFixed(3)} V~|r|=${m.volRetCorr.mean.toFixed(2)}`);
      else if (verbose) console.log(`  FAIL  ${sid}@${tf} ${bad.join(', ')}`);
    }
  }
  add('B1. TF별 팩트 통과', tfFails.length === 0, tfFails.slice(0, 4).join(' | ') || '전체 통과');

  // B2. 봉당 실현변동성 일관성: 모양 보존 모드에서 연변동은 √barsPerYear에
  // 비례하므로, 이를 정규화한 '봉당 σ'가 TF와 무관해야 한다 (u-인플레이션 검사)
  {
    const perBar = SWEEP_TFS.map((tf) => {
      const av = report.random[tf].metrics.annVol.mean;
      return (av / Math.sqrt(barsPerYearOf(tf))) * 100; // %/bar
    });
    const mx = Math.max(...perBar);
    const mn = Math.min(...perBar);
    add('B2. 봉당 변동성 TF 일관성 (max/min < 1.45)',
      mx / mn < 1.45,
      SWEEP_TFS.map((tf, i) => `${tf}:${perBar[i].toFixed(2)}%`).join(' '));
  }

  // B3. 과잉첨도 존재 + 폭발 없음 (자기유사 설계 하 전 TF에서 혼합 유지)
  {
    const ks = SWEEP_TFS.map((tf) => report.random[tf].metrics.exKurt.mean);
    const mn = Math.min(...ks);
    const mx = Math.max(...ks);
    add('B3. 전 TF 과잉첨도 (>0.1) 및 폭발 없음 (<8)',
      mn > 0.1 && mx < 8,
      SWEEP_TFS.map((tf, i) => `${tf}:${ks[i].toFixed(2)}`).join(' '));
  }

  if (verbose) {
    for (const c of checks) console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}\n        [${c.detail}]`);
  }
  return checks;
}

// ---- C. 시나리오 의도 (멀티 TF) ----

const SCENARIO_INTENT = {
  uptrend: (m) => m.totalReturn.mean > 0.08 && m.maxDrawdown.mean > -0.4,
  downtrend: (m) => m.totalReturn.mean < -0.08,
  range: (m) => Math.abs(m.totalReturn.mean) < 0.06,
  breakout: (m) => m.totalReturn.mean > 0.08 && m.maxDrawdown.mean > -0.3,
  pumpdump: (m) => m.maxDrawdown.mean < -0.25,
  squeeze: () => true,
  vrecover: (m) => m.maxDrawdown.mean < -0.12 && m.totalReturn.mean > -0.05,
  random: () => true,
};

function main(runsArg) {
  const RUNS = Number(runsArg) || 200;
  const BARS = 150;
  const t0 = Date.now();

  // 결정론 검증
  const gcfg = { seed: 'det', basePrice: 1000, bars: 60, timeframe: '1h', phases: normalizePhases(SCENARIOS[0].phases) };
  const deterministic =
    JSON.stringify(generateCandles(gcfg).candles) === JSON.stringify(generateCandles(gcfg).candles);

  // 스윕은 대표 4개 시나리오만 (비용), 나머지는 의도 검사 전용
  const SWEEP_SCENARIOS = ['range', 'random', 'uptrend', 'pumpdump'];
  const INTENT_ONLY = SCENARIOS.map((s) => s.id).filter((id) => !SWEEP_SCENARIOS.includes(id));

  const report = {};
  for (const sc of SCENARIOS) report[sc.id] = {};
  for (const sid of SWEEP_SCENARIOS) {
    for (const tf of SWEEP_TFS) {
      const runsHere = tf === '1h' ? RUNS : Math.max(60, Math.round(RUNS / 2));
      report[sid][tf] = mcRun(sid, runsHere, BARS, { timeframe: tf });
    }
  }
  for (const sid of INTENT_ONLY) {
    for (const tf of ['1h', '1d']) {
      report[sid][tf] = mcRun(sid, Math.max(24, Math.round(RUNS / 3)), BARS, { timeframe: tf });
    }
  }
  const genMs = Date.now() - t0;

  const pad = (s, n) => String(s).padEnd(n);
  const fmtPct = (v, d = 1) => `${(v.mean * 100).toFixed(d).padStart(6)}%±${(v.sd * 100).toFixed(0)}`;

  console.log(`\n몬테카를로 검증 v2: ${SWEEP_TFS.length} TF × ${SCENARIOS.length} 시나리오 (기준 ${RUNS}회, ${genMs}ms)`);
  console.log(`결정론: ${deterministic ? 'PASS' : 'FAIL'}\n`);

  // 1h 요약 테이블
  console.log(`${pad('시나리오', 11)}${pad('불변식', 7)}${pad('총수익', 13)}${pad('낙폭', 11)}${pad('연변동', 10)}${pad('첨+', 6)}${pad('AC1|r|', 8)}${pad('레버', 8)}${pad('V~|r|', 7)}${pad('바디', 6)}`);
  for (const sc of SCENARIOS) {
    const m = report[sc.id]['1h'].metrics;
    const invFails = Object.values(report[sc.id]).reduce((s, r) => s + r.invariantFail, 0);
    const inv = invFails === 0 ? 'OK' : `X${invFails}`;
    console.log(
      pad(sc.id, 11) + pad(inv, 7) +
      fmtPct(m.totalReturn) + ' ' +
      fmtPct(m.maxDrawdown).padStart(11) + ' ' +
      `${(m.annVol.mean * 100).toFixed(0).padStart(4)}%±${(m.annVol.sd * 100).toFixed(0)}`.padStart(9) + ' ' +
      m.exKurt.mean.toFixed(2).padStart(5) + ' ' +
      m.ac1abs.mean.toFixed(3).padStart(7) + ' ' +
      m.leverage.mean.toFixed(3).padStart(7) + ' ' +
      m.volRetCorr.mean.toFixed(2). padStart(6) + ' ' +
      m.bodyRange.mean.toFixed(2).padStart(5),
    );
  }
  const invTotal = SCENARIOS.reduce(
    (s, sc) => s + Object.values(report[sc.id]).reduce((a, r) => a + r.invariantFail, 0),
    0,
  );
  console.log(`\n전체 불변식 위반 (모든 TF): ${invTotal}회`);

  console.log('\n[A. 참조 TF(1h) 스타일라이즈드 팩트]');
  const factChecks = checkFacts(report, true);

  console.log('\n[B. 타임프레임 스윕]');
  const tfChecks = checkTimeframes(report, true);

  console.log('\n[C. 시나리오 의도 (1h / 1d)]');
  const intentFails = [];
  for (const sc of SCENARIOS) {
    const fn = SCENARIO_INTENT[sc.id];
    for (const tf of ['1h', '1d']) {
      const m = report[sc.id][tf].metrics;
      const ok = fn ? fn(m) : true;
      if (!ok) intentFails.push(`${sc.id}@${tf}`);
      console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${pad(sc.name, 16)}@${tf.padEnd(3)} ret=${(m.totalReturn.mean * 100).toFixed(1).padStart(6)}% dd=${(m.maxDrawdown.mean * 100).toFixed(1)}%`);
    }
  }

  const failed = [...factChecks, ...tfChecks].filter((c) => !c.ok).length;
  const totalChecks = factChecks.length + tfChecks.length;
  console.log(`\n요약: 팩트+TF ${totalChecks - failed}/${totalChecks} · 의도 ${SCENARIOS.length * 2 - intentFails.length}/${SCENARIOS.length * 2} · 불변식 위반 ${invTotal} · 결정론 ${deterministic ? 'OK' : 'FAIL'}`);
  if (!deterministic || failed > 0 || intentFails.length > 0 || invTotal > 0) process.exitCode = 1;
  else console.log('ALL GREEN');
}
