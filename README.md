# Chart Replayer

시나리오 기반 합성 OHLCV 생성 + 캔들 리플레이 + 녹화 도구.
레벨 오더북 이벤트 시뮬레이션(LOB v5)이 틱 경로·체결량·매물대를 직접 만들고,
OHLCV는 그 결과물이다.

## 실행

```bash
python3 serve.py        # http://localhost:8765 (127.0.0.1 바인딩, no-cache)
# 또는 어떤 정적 서버든 가능. file:// 직접 열기도 동작.
```

## 검증

```bash
node tools/validate.js [runs=200]   # 몬테카를로 스타일라이즈드 팩트 검증 (수 분 소요)
node tools/test_gap.js              # 갭 단일 적용 회귀 테스트
node tools/test_live_and_queue.js   # live_feed/queue_sim 단위 테스트
node tools/test_adversarial_live_feed.js  # 네트워크 파티션/백오프 적대 테스트
```

## 구조

- `src/rng.js` — 결정론적 RNG / `src/orderbook.js` — LevelBook (자체 `OB_DEFAULTS` 보유)
- `src/generator.js` — LOB v5 가격 생성 엔진 (`ENGINE_DEFAULTS` + 페이즈 확장)
- `src/scenarios.js` — 시나리오 프리셋 / `src/stats.js` — 스타일라이즈드 팩트 측정
- `src/chart.js` — 캔버스 차트(리플레이·줌·매물대 오버레이) / `src/recorder.js` — MediaRecorder 래퍼
- `src/live_feed.js`, `src/queue_sim.js` — **미사용 라이브러리 모듈** (Binance/Bybit WS 클라이언트,
  FIFO 큐 매칭 엔진). UI에 연결되어 있지 않으며 Node 테스트로만 검증됨. 향후 실데이터
  리플레이 기능을 위한 독립 컴포넌트.

## 파라미터 소스

슬라이더·매크로 기본값은 `ENGINE_DEFAULTS`(generator.js) → `OB_DEFAULTS`(orderbook.js)
순으로 해석된다. 두 테이블 모두에 없는 키는 엔진이 읽지 않는다.

## 주의

모든 출력은 합성 데이터이며 투자 판단의 근거가 될 수 없다.
`live_feed.js`는 실제 거래소 공개 API에 접속하는 코드를 포함한다 — 별도 사용 시
해당 거래소의 이용약관을 확인할 것.
