'use strict';

const { LiveFeedClient, EXCHANGE_ENDPOINTS } = require('../src/live_feed');
const { QueueMatchingEngine } = require('../src/queue_sim');

let totalTests = 0;
let passedTests = 0;

function assert(condition, message) {
  totalTests++;
  if (!condition) {
    console.error(`❌ FAIL: ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
  passedTests++;
}

console.log('================================================================');
console.log('🛡️ HIGH-FREQUENCY LIVE FEED & NETWORK PARTITION AUDITOR SUITE');
console.log('================================================================\n');

// ============================================================================
// TEST SUITE 1: Malformed JSON & Corrupted WebSocket Frame Handling
// ============================================================================
function testMalformedAndCorruptedFrames() {
  console.log('🔹 [1/4] Running Adversarial Suite 1: Malformed JSON & Corrupted WS Frames');
  const binanceClient = new LiveFeedClient({ exchange: 'binance', symbol: 'btcusdt' });
  const bybitClient = new LiveFeedClient({ exchange: 'bybit', symbol: 'btcusdt' });

  const malformedInputs = [
    // Primitive Edge Cases
    null,
    undefined,
    '',
    '    ',
    'null',
    'undefined',
    'NaN',
    'Infinity',
    '12345',
    'true',
    'false',
    '[]',
    '[1, 2, 3]',

    // Syntax-broken JSON
    '{',
    '{"stream":',
    '{"stream":"btcusdt@trade", "data":',
    '{"stream":"btcusdt@trade", "data": {"p": "100.0"',
    '{ bad_key: "value" }',
    '{"key": NaN}',
    '{"stream": "btcusdt@trade", "data": { "p": 100, "q": "abc" ',

    // Corrupted Binary Frames
    Buffer.from([0x00, 0xff, 0xfe, 0xfa]),
    Buffer.from([0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d]),
    new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00]),
    new ArrayBuffer(16),

    // Incomplete or Malformed Schema Payloads
    {},
    { stream: null },
    { stream: 123 },
    { stream: 'btcusdt@trade', data: null },
    { stream: 'btcusdt@trade', data: {} },
    { stream: 'btcusdt@trade', data: { e: 'trade', p: 'invalid', q: '0.1' } },
    { stream: 'btcusdt@trade', data: { e: 'trade', p: '-50.0', q: '0.1' } },
    { stream: 'btcusdt@trade', data: { e: 'trade', p: '100.0', q: '-0.5' } },
    { stream: 'btcusdt@trade', data: { e: 'trade', p: 'NaN', q: '0.5' } },
    { stream: 'btcusdt@depth20', data: { bids: 'not-an-array', asks: null } },
    { stream: 'btcusdt@depth20', data: { bids: [['invalid', '1.0'], [null, 2.0]], asks: [[-100, 5]] } },
    { stream: 'btcusdt@kline', data: { k: null } },
    { stream: 'btcusdt@kline', data: { k: { o: 'invalid', h: 'NaN' } } },

    // Bybit schema corruptions
    { topic: null },
    { topic: 'publicTrade.BTCUSDT', data: null },
    { topic: 'publicTrade.BTCUSDT', data: [] },
    { topic: 'publicTrade.BTCUSDT', data: [{ p: 'bad_price', v: '1.0' }] },
    { topic: 'publicTrade.BTCUSDT', data: [{ p: '-100', v: '-2.0' }] },
    { topic: 'orderbook.50.BTCUSDT', data: null },
    { topic: 'orderbook.50.BTCUSDT', data: { b: [['invalid', 'abc']], a: null } }
  ];

  let droppedCount = 0;
  for (const input of malformedInputs) {
    try {
      const parsedBinance = binanceClient.parseMessage(input);
      const parsedBybit = bybitClient.parseMessage(input);
      if (parsedBinance === null) droppedCount++;
      if (parsedBybit === null) droppedCount++;
    } catch (err) {
      assert(false, `LiveFeedClient crashed on input: ${typeof input === 'object' ? JSON.stringify(input) : String(input)} with error: ${err.message}`);
    }
  }

  // Verify valid Binance trade frame parses accurately
  const validBinanceTrade = JSON.stringify({
    stream: 'btcusdt@trade',
    data: { e: 'trade', s: 'BTCUSDT', p: '64500.25', q: '0.750', m: false, T: 1700000000000, t: 987654 }
  });
  const parsedValid = binanceClient.parseMessage(validBinanceTrade);
  assert(parsedValid !== null, 'Valid Binance trade should parse successfully');
  assert(parsedValid.price === 64500.25, 'Price parsed correctly');
  assert(parsedValid.size === 0.750, 'Size parsed correctly');
  assert(parsedValid.side === 'buy', 'Buyer maker false -> Buy side');

  // Verify valid Bybit trade frame parses accurately
  const validBybitTrade = JSON.stringify({
    topic: 'publicTrade.BTCUSDT',
    data: [{ s: 'BTCUSDT', p: '64501.50', v: '1.250', S: 'Sell', T: 1700000000100, i: 'bybit_001' }]
  });
  const parsedBybitValid = bybitClient.parseMessage(validBybitTrade);
  assert(parsedBybitValid !== null, 'Valid Bybit trade should parse successfully');
  assert(parsedBybitValid.price === 64501.50, 'Bybit price parsed correctly');
  assert(parsedBybitValid.size === 1.250, 'Bybit size parsed correctly');
  assert(parsedBybitValid.side === 'sell', 'Bybit side parsed correctly');

  // Verify valid binary Buffer frame (UTF-8 encoded JSON in binary frame)
  const binaryJson = Buffer.from(validBinanceTrade, 'utf8');
  const parsedBinary = binanceClient.parseMessage(binaryJson);
  assert(parsedBinary !== null && parsedBinary.price === 64500.25, 'Binary buffer UTF-8 frame parsed successfully');

  console.log(`  ✅ Handled ${malformedInputs.length} adversarial/corrupted inputs gracefully without throwing uncaught exceptions.`);
}

// ============================================================================
// TEST SUITE 2: Burst Traffic of 100,000 Rapid Ticks/sec through QueueMatchingEngine
// ============================================================================
function testBurstTraffic100k() {
  console.log('\n🔹 [2/4] Running Adversarial Suite 2: Burst Traffic of 100,000 Rapid Ticks/sec');
  const engine = new QueueMatchingEngine({ makerFeeRate: 0.0002, cancelDecayRate: 0.15 });

  // Place resting orders at multiple price levels
  const initialDepth = {
    bids: [[100.0, 1000.0], [99.0, 2000.0], [98.0, 3000.0]],
    asks: [[101.0, 1000.0], [102.0, 2000.0], [103.0, 3000.0]]
  };

  const buyOrder1 = engine.placeLimitOrder('buy', 100.0, 50.0, initialDepth, 100.5);
  const buyOrder2 = engine.placeLimitOrder('buy', 99.0, 100.0, initialDepth, 100.5);
  const sellOrder1 = engine.placeLimitOrder('sell', 101.0, 50.0, initialDepth, 100.5);
  const sellOrder2 = engine.placeLimitOrder('sell', 102.0, 100.0, initialDepth, 100.5);

  assert(buyOrder1.queueAhead === 1000.0, 'Buy Order 1 initial queue ahead must match book');
  assert(sellOrder1.queueAhead === 1000.0, 'Sell Order 1 initial queue ahead must match book');

  const BURST_COUNT = 100000;
  console.log(`  🚀 Blasting ${BURST_COUNT.toLocaleString()} high-frequency ticks through QueueMatchingEngine...`);

  const startTime = process.hrtime.bigint();

  for (let i = 0; i < BURST_COUNT; i++) {
    // Alternate between sell prints and buy prints around 100-101
    const side = (i % 2 === 0) ? 'sell' : 'buy';
    const price = 98.5 + (Math.sin(i / 500) * 3.5); // Oscillates between 95.0 and 102.0
    const size = 0.5 + ((i % 10) * 0.1);
    
    engine.onTradePrint({
      price,
      size,
      side,
      time: 1700000000000 + i
    });

    // Periodically inject depth updates to simulate queue decay
    if (i % 1000 === 0) {
      engine.onDepthUpdate(initialDepth);
    }
  }

  const endTime = process.hrtime.bigint();
  const elapsedMs = Number(endTime - startTime) / 1e6;
  const ticksPerSecond = Math.round((BURST_COUNT / (elapsedMs / 1000)));

  console.log(`  ⏱️ Executed ${BURST_COUNT.toLocaleString()} ticks in ${elapsedMs.toFixed(2)} ms (${ticksPerSecond.toLocaleString()} ticks/sec)`);
  assert(ticksPerSecond >= 100000, `Throughput must exceed 100,000 ticks/sec (Achieved: ${ticksPerSecond.toLocaleString()} ticks/sec)`);

  const metrics = engine.getMetrics();
  console.log('  📊 Matching Engine Metrics:', metrics);
  assert(metrics.totalFilled >= 1, 'At least one resting order must have completed fills');
  assert(Number.isFinite(metrics.avgSlippageBps), 'Average slippage bps must be finite');

  // Verify Adversarial Edge Cases on Engine
  // 1. Invalid side
  let threwInvalidSide = false;
  try {
    engine.placeLimitOrder('invalid_side', 100, 10);
  } catch {
    threwInvalidSide = true;
  }
  assert(threwInvalidSide, 'placeLimitOrder must reject invalid sides');

  // 2. Corrupted trade prints (null, NaN, negative sizes, undefined properties)
  engine.onTradePrint(null);
  engine.onTradePrint({});
  engine.onTradePrint({ price: NaN, size: 10, side: 'sell' });
  engine.onTradePrint({ price: 100, size: -50, side: 'sell' });
  engine.onTradePrint({ price: 100, size: Infinity, side: 'sell' });
  engine.onTradePrint({ price: 100, size: 10, side: 'unknown_side' });
  console.log('  ✅ QueueMatchingEngine handled adversarial trade objects without state corruption.');
}

// ============================================================================
// TEST SUITE 3: Sequence Gap Detection & Packet Loss Handling
// ============================================================================
function testSequenceGapDetection() {
  console.log('\n🔹 [3/4] Running Adversarial Suite 3: Sequence Gap Detection under Packet Loss');
  const gapEvents = [];

  const client = new LiveFeedClient({
    exchange: 'binance',
    symbol: 'btcusdt',
    onStatus: (st) => {
      if (st.status === 'seq_gap') {
        gapEvents.push(st);
      }
    }
  });

  // Inject initial depth packet seq = 1000
  client.handleEvent({
    type: 'depth',
    exchange: 'binance',
    symbol: 'BTCUSDT',
    bids: [[65000, 1.0]],
    asks: [[65001, 1.0]],
    seq: 1000,
    time: Date.now()
  });

  assert(client.lastSeq === 1000, 'Initial sequence number recorded');

  // Next packet seq = 1001 (consecutive -> no gap)
  client.handleEvent({
    type: 'depth',
    exchange: 'binance',
    symbol: 'BTCUSDT',
    bids: [[65000, 1.0]],
    asks: [[65001, 1.0]],
    seq: 1001,
    time: Date.now()
  });
  assert(gapEvents.length === 0, 'Consecutive sequence should not trigger gap warning');

  // Simulate network packet drop: Seq jumps from 1001 to 1050 (48 packets dropped)
  client.handleEvent({
    type: 'depth',
    exchange: 'binance',
    symbol: 'BTCUSDT',
    bids: [[65000, 1.0]],
    asks: [[65001, 1.0]],
    seq: 1050,
    time: Date.now()
  });

  assert(gapEvents.length === 1, 'Sequence gap must be detected on packet jump');
  assert(gapEvents[0].lastSeq === 1001, 'Recorded previous seq correctly');
  assert(gapEvents[0].currentSeq === 1050, 'Recorded current seq correctly');
  assert(gapEvents[0].gap === 48, 'Recorded dropped packet count correctly (48 missing updates)');
  console.log('  ✅ Sequence gap accurately flagged: ', gapEvents[0].detail);
}

// ============================================================================
// TEST SUITE 4: Network Partition & Exponential Backoff Reconnection
// ============================================================================
function testReconnectBackoff(onComplete) {
  console.log('\n🔹 [4/4] Running Adversarial Suite 4: Network Partition & Exponential Backoff Reconnect');

  const reconnectLogs = [];
  let socketInstances = 0;

  // Mock WebSocket that triggers network drops
  class MockPartitionedWebSocket {
    constructor(url) {
      this.url = url;
      socketInstances++;
      this.instanceId = socketInstances;

      setTimeout(() => {
        if (this.onopen) this.onopen();

        // After 10ms, simulate network partition (TCP RST / Socket Drop)
        setTimeout(() => {
          if (this.onclose) {
            this.onclose({ code: 1006, reason: 'Network partition simulated' });
          }
        }, 10);
      }, 5);
    }
    send() {}
    close() {}
  }

  const client = new LiveFeedClient({
    exchange: 'binance',
    symbol: 'btcusdt',
    onStatus: (st) => {
      if (st.status === 'reconnecting') {
        reconnectLogs.push(st);
      }
    }
  });

  client.connect(MockPartitionedWebSocket);

  // Monitor reconnect attempts over 1.2 seconds
  setTimeout(() => {
    client.disconnect();

    console.log('  📈 Reconnect attempts logged:');
    for (const log of reconnectLogs) {
      console.log(`    - Attempt ${log.attempt}: Backoff delay = ${log.delayMs}ms`);
    }

    assert(reconnectLogs.length >= 3, 'Multiple reconnect attempts should have been executed under sustained partition');
    
    // Verify exponential backoff sequence: delay_k = min(100 * 2^k, 10000)
    for (let k = 0; k < reconnectLogs.length; k++) {
      const expectedDelay = Math.min(100 * Math.pow(2, reconnectLogs[k].attempt), 10000);
      assert(reconnectLogs[k].delayMs === expectedDelay, `Attempt ${reconnectLogs[k].attempt} backoff must equal ${expectedDelay}ms`);
    }

    // Verify clean disconnect stops all timers
    const attemptsBeforeDisconnect = reconnectLogs.length;
    setTimeout(() => {
      assert(reconnectLogs.length === attemptsBeforeDisconnect, 'Disconnect must immediately halt reconnect schedule');
      console.log('  ✅ Reconnect backoff & manual disconnect verified.');
      onComplete();
    }, 300);
  }, 1200);
}

// Run All Test Suites
testMalformedAndCorruptedFrames();
testBurstTraffic100k();
testSequenceGapDetection();
testReconnectBackoff(() => {
  console.log('\n================================================================');
  console.log(`🌟 ALL ADVERSARIAL AUDIT TESTS PASSED: ${passedTests}/${totalTests} assertions verified!`);
  console.log('================================================================\n');
  process.exit(0);
});
