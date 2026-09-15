'use strict';

/*
 * 시나리오 = 페이즈 배열. 각 필드 (단위: %/bar)
 *   drift    : 앵커가 흘러갈 방향 (추세)
 *   vol      : 기본 변동성, volEnd와 다르면 페이즈 내 선형 보간
 *   kappa    : 평균 회귀 강도 (높을수록 앵커에 달라붙음 → 박스)
 *   volBias  : 거래량 배율
 *   jumpProb/jumpSize : 이벤트성 점프
 */

const SCENARIOS = [
  {
    id: 'uptrend',
    name: '상승 추세',
    desc: '누적 → 본격 상승 → 조정 → 재상승',
    phases: [
      { label: '누적', bars: 35, drift: 0.03, vol: 0.85, volEnd: 0.7, kappa: 0.1, volBias: 0.85 },
      { label: '상승', bars: 55, drift: 0.3, vol: 1.0, kappa: 0.04, volBias: 1.3, jumpProb: 0.006, jumpSize: 0.02 },
      { label: '조정', bars: 18, drift: -0.1, vol: 1.25, kappa: 0.15, volBias: 1.1 },
      { label: '재상승', bars: 42, drift: 0.26, vol: 0.95, kappa: 0.05, volBias: 1.2 },
    ],
  },
  {
    id: 'downtrend',
    name: '하락 추세',
    desc: '분배 → 본격 하락 → 반등 실패 → 추가 하락',
    phases: [
      { label: '분배', bars: 35, drift: 0.0, vol: 0.9, kappa: 0.12, volBias: 1.0 },
      { label: '하락', bars: 55, drift: -0.32, vol: 1.1, kappa: 0.04, volBias: 1.35, jumpProb: 0.008, jumpSize: 0.025 },
      { label: '반등', bars: 16, drift: 0.08, vol: 1.2, kappa: 0.18, volBias: 0.9 },
      { label: '추락', bars: 44, drift: -0.28, vol: 1.0, kappa: 0.04, volBias: 1.25 },
    ],
  },
  {
    id: 'range',
    name: '박스권',
    desc: '지지/저항 사이 왕복, 낮은 추세',
    phases: [
      { label: '박스', bars: 150, drift: 0, vol: 0.75, kappa: 0.3, volBias: 1.0 },
    ],
  },
  {
    id: 'breakout',
    name: '돌파',
    desc: '변동성 압축 → 돌파 → 확장',
    phases: [
      { label: '압축', bars: 70, drift: 0, vol: 0.6, volEnd: 0.45, kappa: 0.35, volBias: 0.75 },
      { label: '돌파', bars: 8, drift: 0.9, vol: 2.4, kappa: 0, volBias: 3.0, jumpProb: 0.06, jumpSize: 0.03 },
      { label: '확장', bars: 52, drift: 0.28, vol: 1.3, kappa: 0.03, volBias: 1.4 },
    ],
  },
  {
    id: 'pumpdump',
    name: '급등락',
    desc: '이륙 → 분배 → 붕괴 (점프 많음)',
    phases: [
      { label: '이륙', bars: 22, drift: 1.7, vol: 2.6, kappa: 0, volBias: 3.2, jumpProb: 0.07, jumpSize: 0.04 },
      { label: '분배', bars: 18, drift: 0.05, vol: 1.9, kappa: 0.05, volBias: 2.2 },
      { label: '붕괴', bars: 30, drift: -1.2, vol: 2.8, kappa: 0, volBias: 2.8, jumpProb: 0.06, jumpSize: 0.04 },
    ],
  },
  {
    id: 'squeeze',
    name: '변동성 수렴→확장',
    desc: '스퀴즈 후 방향성 출발',
    phases: [
      { label: '수렴', bars: 65, drift: 0.01, vol: 0.95, volEnd: 0.3, kappa: 0.25, volBias: 0.7 },
      { label: '확장', bars: 55, drift: 0.35, vol: 2.0, kappa: 0.02, volBias: 1.6, jumpProb: 0.02, jumpSize: 0.03 },
    ],
  },
  {
    id: 'vrecover',
    name: 'V자 회복',
    desc: '급락 → 바닥 다지기 → 회복',
    phases: [
      { label: '하락', bars: 45, drift: -0.36, vol: 1.3, kappa: 0.03, volBias: 1.3 },
      { label: '바닥', bars: 22, drift: 0, vol: 1.5, kappa: 0.3, volBias: 1.5 },
      { label: '회복', bars: 58, drift: 0.48, vol: 1.1, kappa: 0.04, volBias: 1.4 },
    ],
  },
  {
    id: 'random',
    name: '랜덤 워크',
    desc: '순수 랜덤 베이스라인',
    phases: [{ label: '랜덤', bars: 130, drift: 0, vol: 1.0, kappa: 0, volBias: 1 }],
  },
];

function normalizePhases(phases) {
  const out = [];
  for (const p of phases) {
    out.push({
      label: String(p.label || '?'),
      bars: Math.max(1, Number(p.bars) || 10),
      drift: Number(p.drift) || 0,
      vol: Math.max(0.01, Number(p.vol) || 1),
      volEnd: p.volEnd !== undefined ? Math.max(0.01, Number(p.volEnd) || 1) : undefined,
      kappa: Math.max(0, Number(p.kappa) || 0),
      volBias: Math.max(0, Number(p.volBias) || 1),
      jumpProb: Math.max(0, Number(p.jumpProb) || 0),
      jumpSize: Math.max(0, Number(p.jumpSize) || 0),
    });
  }
  return out;
}
