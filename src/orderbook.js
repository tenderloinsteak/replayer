'use strict';

/*
 * ============================================================================
 * LevelBook v5 — 실제 가격 레벨 오더북 (매물대 · 세력 연동)
 * ============================================================================
 *
 * [구조]
 *   가격을 '틱 레벨'(정수) 공간에서 다룬다. 중심(mid) ±W 레벨의 슬라이딩
 *   윈도우에 각 레벨별 잔여 수량(qty)과 매물대 메모리(mem)를 유지한다.
 *
 *   - qty[i] : 해당 가격 레벨에 resting 중인 지정가 수량
 *   - mem[i] : 그 레벨에서 벌어진 체결의 누적 기억 (느린 감쇠)
 *              → 과거 격전지는 다시 두꺼워진다 = 매물대
 *
 * [이벤트] (베이스 바당 E개, 자기유사 — 가시 바당 총량 일정)
 *   market : 터치에서 안쪽으로 레벨을 걸으며 체결. 빈 레벨은 통과,
 *            채워진 레벨은 소진 후 다음 레벨로 → 체결량과 가격 이동이
 *            장부 두께에서 자연 발생한다.
 *   limit  : 터치 근처 지수 분포 배치 + 매물대 편향 재배치.
 *            앵커 대비 이탈 시 반대편 리필이 우세해져 평균회귀가 서명된다.
 *
 * [연동]
 *   u (국면)     → 시장가 비중과 크기 배수 (플로우 강도)
 *   phase drift  → 방향 확률 바이어스
 *   κ/dev        → 반대편 흐름 바이어스 (앵커 회귀)
 *   momentum     → 방향 관성
 *   jumps        → 스윕 버스트 (다중 레벨 소진)
 *   whales/chase → 대형 프린트 · 돌파 추격
 *   세력 inst    → 느린 방향 압력 + 흡수 이벤트 (고물량·저임팩트)
 */

const OB_DEFAULTS = {
  eventsPerVis: 44,     // 가시 바당 이벤트 수 (자기유사)
  spreadLv: 2,          // 기본 스프레드 (레벨)
  refillBase: 26,       // 지정가 1회 배치량
  memDecayVis: 0.03,    // 매물대 메모리 감쇠 (가시바당)
  memWeight: 0.10,      // 체결 → 매물대 누적 가중
  refillMemBias: 1.6,   // 리필 시 매물대 편향
  depthTheta: 0.12,
  depthConsume: 0.06,
  depthCasc: 1.3,
  depthXi: 0.10,
  obCoupling: 2.0,
  execNoise: 0.18,
  obImpactScale: 0.37,
  volDepthCoup: 0.6,
  herdingK: 0.5,
  cascVol: 0.7,
  whaleRate: 0.004,
  whaleMax: 8,
};

const OB_FLOW_MAX = 14;

class LevelBook {
  constructor(P = {}, rng, basePrice, tickPx) {
    const o = Object.assign({}, OB_DEFAULTS, P);
    this.rng = rng;
    this.W = 56;
    this.size = 2 * this.W + 1;
    this.qty = new Float64Array(this.size);
    this.mem = new Float64Array(this.size);
    this.origin = 0;
    this.tickPx = tickPx;
    this.midLvl = Math.round(basePrice / tickPx);

    // 파라미터
    this.eventsPerVis = Math.max(6, o.eventsPerVis);
    this.spreadLv = Math.max(1, o.spreadLv);
    this.refillBase = o.refillBase;
    this.memDecayV = Math.max(0, Math.min(0.3, o.memDecayVis));
    this.memWeight = Math.max(0, o.memWeight);
    this.refillMemBias = Math.max(0, o.refillMemBias);
    this.depthTheta = Math.max(1e-4, o.depthTheta);
    this.rhoC = Math.max(0, o.depthConsume);
    this.casc = Math.max(0, o.depthCasc);
    this.xiD = Math.max(0, o.depthXi);
    this.coupling = Math.max(0, o.obCoupling);
    this.execNoise = Math.max(0, o.execNoise);
    this.impactScale = o.obImpactScale !== undefined ? o.obImpactScale : 1;
    this.depthVolCoup = Math.max(0, o.volDepthCoup !== undefined ? o.volDepthCoup : 0.6);
    this.herdingK = Math.max(0, o.herdingK !== undefined ? o.herdingK : 0.5);
    this.whaleRate = Math.max(0, o.whaleRate || 0);
    this.whaleMax = Math.max(2, o.whaleMax || 8);
    this.cascLvl = Math.max(0, o.depthCasc !== undefined ? o.depthCasc : 2.0);

    // 상태
    this.d = 1;
    this.lnD = 0;
    this.inst = 0;          // 세력 방향 압력 [-2,2]
    this.chase = 0;         // 돌파 추격 상태
    this.momState = 0;      // 최근 체결 방향 EMA
    this.prevF = 0;
    this.evAcc = 0;
    this.barFilled = 0;

    // 초기 분포 시딩: 중심 근처 두껍게
    for (let i = 0; i < this.size; i++) {
      const off = Math.abs(i - this.W);
      this.qty[i] = Math.max(4, 60 * Math.exp(-off / 22) * (0.6 + rng.next()));
    }

    // zG 자기표준화 (국면 컨트롤러 스케일 프리)
    this.zEw = null;
  }

  /* 절대 레벨 → 윈도우 인덱스 보장 (대량 시프트, 무루프 보정) */
  ensure(lvl) {
    // 위로 이탈: origin 증가 → 내용은 낮은 인덱스로 시프트
    if (lvl >= this.origin + this.size) {
      const k = Math.min(lvl - (this.origin + this.size) + 1, this.size);
      this.qty.copyWithin(0, k); this.qty.fill(0, this.size - k);
      this.mem.copyWithin(0, k); this.mem.fill(0, this.size - k);
      this.origin += k;
    }
    // 아래로 이탈: origin 감소 → 내용은 높은 인덱스로 시프트
    if (lvl < this.origin) {
      const k = Math.min(this.origin - lvl, this.size);
      this.qty.copyWithin(k, 0, this.size - k); this.qty.fill(0, 0, k);
      this.mem.copyWithin(k, 0, this.size - k); this.mem.fill(0, 0, k);
      this.origin -= k;
    }
  }

  /* 시장가 워크: dir 방향으로 size 소진. 체결가(level) 반환 */
  beginBar() { this.barFilled = 0; }

  walk(dir, size) {
    const startMid = this.midLvl;
    const consumed = []; // [idx, 터치로부터 오프셋] — 프로파일 보존 리로드용
    let lvl = dir > 0 ? this.midLvl + this.spreadLv : this.midLvl - this.spreadLv;
    let left = size;
    let guard = 0;
    let lastFill = lvl;
    const maxGuard = Math.min(this.size, 48); // 진공 관련 거리 상한 — 방향 비대칭 모멘텀 억제
    while (left > 0.01 && guard++ < maxGuard) {
      this.ensure(lvl);
      const i = lvl - this.origin;
      const avail = this.qty[i];
      if (avail > 1e-6) {
        const take = Math.min(avail, left);
        this.qty[i] -= take;
        left -= take;
        this.barFilled += take;
        this.mem[i] += take * this.memWeight;
        lastFill = lvl;
        if (this.qty[i] <= 1e-6) {
          lvl += dir;
          /* 하락 캐스케이스 크기 증폭은 제거: 깊이 소진 자체가 |r| 비대칭을
           * 만들어 레버리지 효과(변동성 채널)를 주고, 크기 증폭은 부호 지속
           * (AC1(r) 과다)를 만든다는 것이 분해 측정으로 확인됨 */
          consumed.push([i, Math.abs(lvl - startMid)]);
          continue;
        }
        break;                                              // 잔량 남음 → 마감
      } else {
        /* 빈 레벨: 즉시 재배치하는 HFT 유동이 메운다 — 자유낙하 방지,
         * 체결량 발생, 그 자리에 얇은 유동 잔존 */
        const pass = this.refillBase * 0.12;
        this.qty[i] += pass * 2;
        left -= pass * 0.45;
        this.barFilled += pass * 0.45;
        this.mem[i] += pass * 0.05;
        lastFill = lvl;
        lvl += dir;
      }
    }
    this.midLvl = Math.max(lastFill, 1);
    /* MM 프로파일 보존 리로드: 소진 레벨을 '터치 오프셋별 원래 두께'까지
     * 복원한다. 전량 평탄 리로드는 깊이 프로파일을 파괴해 √V 법칙을 깨고,
     * 무복원은 소진 측 편얕음이 방향 모멘텀을 과잉 만든다 (둘 다 검증 확인). */
    for (const [i, off] of consumed) {
      const target = this.refillBase * 2.3 *
        Math.exp(-off / 22) * (0.8 + 0.4 * this.rng.next());
      if (this.qty[i] < target) this.qty[i] = target;
    }
    return { lvl: this.midLvl, filled: this.barFilled };
  }

  /* 터치 깊이: 시장가 진입 방향 최상단 레벨의 잔량 — 스윕퍼는 장부를 보고 크기를 정한다 */
  touchDepth(dir) {
    const lvl = dir > 0 ? this.midLvl + this.spreadLv : this.midLvl - this.spreadLv;
    this.ensure(lvl);
    return this.qty[lvl - this.origin];
  }

  /* 지정가 리필: 양쪽 터치 근처 + 매물대 편향 + 앵커 반대편 우위 */
  refill(devZ) {
    for (let k = 0; k < 2; k++) {
      const dir = k === 0 ? -1 : 1;
      const off = Math.floor(Math.pow(this.rng.next(), 2.0) * this.W * 0.5);
      const lvl = this.midLvl + dir * (this.spreadLv + off);
      this.ensure(lvl);
      const i = lvl - this.origin;
      let amt = this.refillBase * (0.4 + this.rng.next());
      if (this.mem[i] > 0 && this.rng.next() < 0.3) {
        amt *= 1 + this.refillMemBias * Math.min(3, this.mem[i]);
      }
      // 평균회귀: 앵커 반대편(가격 하방이면 bid 쪽) 리필 우위
      const anchorSide = (dir < 0 && devZ > 0) || (dir > 0 && devZ < 0);
      if (anchorSide) amt *= 1 + 0.12 * Math.min(2, Math.abs(devZ));
      this.qty[i] += amt;
    }
  }

  /* 대칭 바닥: 터치 주변 최소 깊이를 양쪽 동일하게 보장 —
   * 진행방향 앞이 항상 박한 상태(통과 레벨 잔박)가 만드는
   * 방향 모멘텀을 제거한다 (AC1(r) 과다의 원인) */
  symmetricFloor() {
    for (let off = -16; off <= 16; off++) {
      const lvl = this.midLvl + off;
      this.ensure(lvl);
      const i = lvl - this.origin;
      const floor = this.refillBase * 2.3 * Math.exp(-Math.abs(off) / 30) * 0.70;
      if (this.qty[i] < floor) this.qty[i] = floor;
    }
  }

  /* 매물대 메모리 감쇠 + 글로벌 리필 (그룹 경계) */
  maintenance() {
    const decay = 1 - this.memDecayV;
    for (let i = 0; i < this.size; i++) {
      this.mem[i] *= decay;
      this.qty[i] = Math.max(this.qty[i], 4) * 1.01; // 바닥 완충·완만한 팽창
    }
  }

  /* 장부 스냅샷: mid 중심 ±half 레벨의 잔량/매물대 (차트 깊이 프로파일용) */
  snapshot(half = 20) {
    const q = new Float32Array(half * 2 + 1);
    const m = new Float32Array(half * 2 + 1);
    for (let off = -half; off <= half; off++) {
      const lvl = this.midLvl + off;
      this.ensure(lvl);
      const i = lvl - this.origin;
      q[off + half] = this.qty[i];
      m[off + half] = this.mem[i];
    }
    return { mid: this.midLvl, half, q, m };
  }
}

if (typeof module !== 'undefined') module.exports = { LevelBook, OB_DEFAULTS };
