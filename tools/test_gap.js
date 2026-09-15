'use strict';

/*
 * 갭 단일 적용 검증: gapProb=1이면 매 바 갭이 발생한다.
 * open[i] / close[i-1] 의 절대 로그비율 중앙값이 gapVol% 스케일(±계수 0.3~1.3)에
 * 있어야 한다 — pxAdj 이중 적용 시 약 2배로 측정된다.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'src');
const libs = ['rng.js', 'orderbook.js', 'generator.js', 'stats.js', 'scenarios.js']
  .map((f) => fs.readFileSync(path.join(SRC, f), 'utf8'))
  .join('\n;\n');

vm.runInThisContext(
  libs +
    '\n;\n' +
    `
const GAP_VOL = 1.5; // % 단위 (슬라이더와 동일)
const cfg = {
  seed: 'gap_test', basePrice: 1000, bars: 300, timeframe: '1h',
  gapProb: 1, gapVol: GAP_VOL,
  phases: normalizePhases(SCENARIOS.find(s => s.id === 'random').phases),
};
const { candles } = generateCandles(cfg);

const gaps = [];
for (let i = 1; i < candles.length; i++) {
  gaps.push(Math.abs(Math.log(candles[i].o / candles[i - 1].c)));
}
gaps.sort((a, b) => a - b);
const med = gaps[Math.floor(gaps.length / 2)];
const medPct = med * 100;

// 기대: |갭| ~ gapVol% × U(0.3, 1.3) → 중앙값 ≈ 1.5% × 0.8 = 1.2%
// 이중 적용이면 ≈ 2.4%로 측정됨
console.log('갭 크기 중앙값: ' + medPct.toFixed(2) + '% (기대 ≈ ' + (GAP_VOL * 0.8).toFixed(1) + '%, 이중적용 시 ≈ ' + (GAP_VOL * 1.6).toFixed(1) + '%)');
if (medPct < 0.5 || medPct > 2.0) {
  console.error('FAIL: 갭 크기가 단일 적용 범위를 벗어남');
  process.exitCode = 1;
} else {
  console.log('PASS: 갭 단일 적용 확인');
}
`,
  { filename: 'replayer-gap-test.js' },
);
