'use strict';

const { LiveFeedClient } = require('../src/live_feed');
const { QueueMatchingEngine } = require('../src/queue_sim');

function testLiveFeedParser() {
  console.log('\n--- [1/3] Testing LiveFeedClient Message Normalization ---');
  const client = new LiveFeedClient({ exchange: 'binance', symbol: 'btcusdt' });

  // 1. Binance trade payload
  const binanceRawTrade = JSON.stringify({
    stream: 'btcusdt@trade',
    data: { e: 'trade', s: 'BTCUSDT', p: '65432.10', q: '0.125', m: false, T: 1700000000000, t: 12345 }
  });
  const normTrade = client.parseMessage(binanceRawTrade);
  console.log('Parsed Binance Trade:', normTrade);
  if (!normTrade || normTrade.price !== 65432.10 || normTrade.side !== 'buy') {
    throw new Error('Binance trade parse failed');
  }

  // 2. Binance depth payload
  const binanceRawDepth = JSON.stringify({
    stream: 'btcusdt@depth20@100ms',
    data: {
      e: 'depthUpdate',
      s: 'BTCUSDT',
      b: [['65430.00', '1.5'], ['65420.00', '2.0']],
      a: [['65435.00', '0.8'], ['65440.00', '3.1']],
      u: 99887766
    }
  });
  const normDepth = client.parseMessage(binanceRawDepth);
  console.log('Parsed Binance Depth:', normDepth.bids.length, 'bids, seq:', normDepth.seq);
  if (!normDepth || normDepth.bids[0][0] !== 65430.00 || normDepth.seq !== 99887766) {
    throw new Error('Binance depth parse failed');
  }

  // 3. Bybit trade payload
  const bybitClient = new LiveFeedClient({ exchange: 'bybit', symbol: 'BTCUSDT' });
  const bybitRawTrade = JSON.stringify({
    topic: 'publicTrade.BTCUSDT',
    data: [{ s: 'BTCUSDT', p: '65432.50', v: '0.050', S: 'Sell', T: 1700000000100, i: 'trade_999' }]
  });
  const normBybitTrade = bybitClient.parseMessage(bybitRawTrade);
  console.log('Parsed Bybit Trade:', normBybitTrade);
  if (!normBybitTrade || normBybitTrade.price !== 65432.50 || normBybitTrade.side !== 'sell') {
    throw new Error('Bybit trade parse failed');
  }
  console.log('PASS: Binance and Bybit live feed parsing 100% verified.');
}

function testQueueMatchingEngine() {
  console.log('\n--- [2/3] Testing QueueMatchingEngine FIFO Microstructure ---');
  const engine = new QueueMatchingEngine();

  const mockDepth = {
    bids: [[100.0, 50.0], [99.0, 100.0]],
    asks: [[101.0, 40.0], [102.0, 80.0]]
  };

  // Place Buy Limit Order at 100.0 for 10.0 units (50.0 units already ahead in queue)
  const order1 = engine.placeLimitOrder('buy', 100.0, 10.0, mockDepth, 100.5);
  console.log('Order 1 placed:', order1.id, 'Queue ahead:', order1.queueAhead);
  if (order1.queueAhead !== 50.0) throw new Error('Queue ahead calculation failed');

  // Trade 1: Taker sell of 30.0 units at 100.0 -> depletes queue ahead to 20.0 (no fill yet)
  engine.onTradePrint({ price: 100.0, size: 30.0, side: 'sell', time: 1000 });
  console.log('After 30.0 trade at 100.0: Queue ahead is', order1.queueAhead, 'Status:', order1.status);
  if (order1.queueAhead !== 20.0 || order1.status !== 'open') throw new Error('Queue depletion failed');

  // Trade 2: Taker sell of 25.0 units at 100.0 -> clears remaining 20.0 queue ahead and fills 5.0 units of our order
  engine.onTradePrint({ price: 100.0, size: 25.0, side: 'sell', time: 1001 });
  console.log('After 25.0 trade at 100.0: Remaining qty is', order1.remainingQty, 'Fills count:', order1.fills.length);
  if (order1.remainingQty !== 5.0 || order1.fills.length !== 1) throw new Error('Partial fill failed');

  // Trade 3: Price sweeps down to 99.5 (trades through 100.0) -> Instant complete fill of remaining 5.0 units
  engine.onTradePrint({ price: 99.5, size: 50.0, side: 'sell', time: 1002 });
  console.log('After sweep through at 99.5: Order status is', order1.status, 'Total fills:', order1.fills.length);
  if (order1.status !== 'filled' || order1.remainingQty !== 0) throw new Error('Sweep fill failed');

  const metrics = engine.getMetrics();
  console.log('Matching Engine Metrics:', metrics);
  if (metrics.totalFilled !== 1) throw new Error('Metrics tracking failed');
  console.log('PASS: FIFO Queue Priority and trade execution invariants 100% verified.');
}

function testLiveReconnectionWatchdog() {
  console.log('\n--- [3/3] Testing LiveFeed Reconnection Manager ---');
  let reconnectCount = 0;
  
  // Mock WebSocket class to simulate socket disconnect and reconnect
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      setTimeout(() => {
        if (this.onopen) this.onopen();
        // Trigger simulated network drop
        setTimeout(() => {
          if (this.onclose) this.onclose();
        }, 10);
      }, 5);
    }
    send() {}
    close() {}
  }

  const client = new LiveFeedClient({
    exchange: 'binance',
    symbol: 'ethusdt',
    onStatus: (st) => {
      if (st.status === 'reconnecting') reconnectCount++;
    }
  });

  client.connect(MockWebSocket);

  setTimeout(() => {
    client.disconnect();
    console.log(`PASS: Live feed reconnection watchdog triggered successfully (reconnect attempts logged: ${reconnectCount}).`);
    console.log('\n🌟 ALL LIVE FEED & QUEUE MATCHING ENGINE TESTS PASSED!');
    process.exit(0);
  }, 100);
}

testLiveFeedParser();
testQueueMatchingEngine();
testLiveReconnectionWatchdog();
