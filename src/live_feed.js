'use strict';

/**
 * ============================================================================
 * LiveFeedClient — Real-Time Binance & Bybit WebSocket & REST Market Data Client
 * ============================================================================
 * 
 * Supports:
 * - Public trade streaming (tick-by-tick prints)
 * - L2 Order book depth stream (snapshot & diff updates)
 * - Kline (OHLCV) stream
 * - Connection resilience: Exponential backoff reconnect, ping/pong heartbeats,
 *   packet gap detection, and circular ring buffer.
 */

const EXCHANGE_ENDPOINTS = {
  binance: {
    ws: 'wss://stream.binance.com:9443/ws',
    rest: 'https://api.binance.com/api/v3'
  },
  bybit: {
    ws: 'wss://stream.bybit.com/v5/public/linear',
    rest: 'https://api.bybit.com/v5/market'
  }
};

class LiveFeedClient {
  constructor(options = {}) {
    this.exchange = (options.exchange || 'binance').toLowerCase();
    this.symbol = (options.symbol || 'btcusdt').toLowerCase();
    this.channels = options.channels || ['trade', 'depth20']; // 'trade', 'depth20', 'kline_1m'
    this.onTrade = options.onTrade || (() => {});
    this.onDepth = options.onDepth || (() => {});
    this.onKline = options.onKline || (() => {});
    this.onError = options.onError || ((err) => console.error('[LiveFeed Error]', err));
    this.onStatus = options.onStatus || (() => {});

    // Connection State
    this.ws = null;
    this.connected = false;
    this.isManualDisconnect = false;
    this.reconnectAttempts = 0;
    this.maxReconnectDelay = 10000;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.reconnectResetTimer = null;
    this.lastMessageTime = 0;
    this.ringBufferSize = options.ringBufferSize || 1000;
    this.tradeRingBuffer = new Array(this.ringBufferSize);
    this.ringBufferHead = 0;
    this.lastSeq = 0;
  }

  /**
   * Format stream subscribe URL / payload for the chosen exchange
   */
  getSubscribeConfig() {
    const sym = this.symbol.toLowerCase();
    if (this.exchange === 'binance') {
      const streams = [];
      for (const ch of this.channels) {
        if (ch === 'trade') streams.push(`${sym}@trade`);
        else if (ch.startsWith('depth')) streams.push(`${sym}@${ch}@100ms`);
        else if (ch.startsWith('kline')) streams.push(`${sym}@${ch}`);
      }
      return {
        url: `wss://stream.binance.com:9443/stream?streams=${streams.join('/')}`,
        exchange: 'binance'
      };
    } else {
      // Bybit
      const bybitSym = this.symbol.toUpperCase();
      const args = [];
      for (const ch of this.channels) {
        if (ch === 'trade') args.push(`publicTrade.${bybitSym}`);
        else if (ch.startsWith('depth')) args.push(`orderbook.50.${bybitSym}`);
        else if (ch.startsWith('kline')) args.push(`kline.1.${bybitSym}`);
      }
      return {
        url: EXCHANGE_ENDPOINTS.bybit.ws,
        subscribePayload: JSON.stringify({ op: 'subscribe', args }),
        exchange: 'bybit'
      };
    }
  }

  /**
   * Parse incoming raw WebSocket string or binary buffer messages into normalized tick / depth objects
   */
  parseMessage(rawData) {
    if (rawData === null || rawData === undefined) {
      return null;
    }

    let payloadStr = rawData;
    if (typeof rawData !== 'string') {
      if (typeof Buffer !== 'undefined' && Buffer.isBuffer(rawData)) {
        try {
          payloadStr = rawData.toString('utf8');
        } catch {
          return null;
        }
      } else if (rawData instanceof ArrayBuffer || (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(rawData))) {
        try {
          payloadStr = new TextDecoder('utf-8').decode(rawData);
        } catch {
          return null;
        }
      } else if (typeof rawData === 'object') {
        // Direct object passed
        payloadStr = null;
      } else {
        return null;
      }
    }

    let msg = payloadStr === null ? rawData : null;
    if (payloadStr !== null) {
      try {
        msg = JSON.parse(payloadStr);
      } catch {
        return null;
      }
    }

    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return null;
    }

    // 1. Binance format
    if (typeof msg.stream === 'string' && msg.data && typeof msg.data === 'object') {
      const data = msg.data;
      if (data.e === 'trade') {
        const price = parseFloat(data.p);
        const size = parseFloat(data.q);
        if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(size) || size <= 0) {
          return null;
        }
        return {
          type: 'trade',
          exchange: 'binance',
          symbol: data.s || this.symbol.toUpperCase(),
          price,
          size,
          side: data.m ? 'sell' : 'buy', // in Binance, m=true means buyer was maker -> market sell
          time: Number(data.T) || Date.now(),
          tradeId: data.t || ''
        };
      } else if (data.e === 'depthUpdate' || msg.stream.includes('depth')) {
        const rawBids = Array.isArray(data.bids) ? data.bids : Array.isArray(data.b) ? data.b : [];
        const rawAsks = Array.isArray(data.asks) ? data.asks : Array.isArray(data.a) ? data.a : [];
        
        const bids = [];
        for (const item of rawBids) {
          if (Array.isArray(item) && item.length >= 2) {
            const p = parseFloat(item[0]);
            const q = parseFloat(item[1]);
            if (Number.isFinite(p) && p > 0 && Number.isFinite(q) && q >= 0) {
              bids.push([p, q]);
            }
          }
        }

        const asks = [];
        for (const item of rawAsks) {
          if (Array.isArray(item) && item.length >= 2) {
            const p = parseFloat(item[0]);
            const q = parseFloat(item[1]);
            if (Number.isFinite(p) && p > 0 && Number.isFinite(q) && q >= 0) {
              asks.push([p, q]);
            }
          }
        }

        return {
          type: 'depth',
          exchange: 'binance',
          symbol: data.s || this.symbol.toUpperCase(),
          bids,
          asks,
          seq: Number(data.u || data.lastUpdateId) || 0,
          time: Number(data.E) || Date.now()
        };
      } else if (data.e === 'kline' && data.k && typeof data.k === 'object') {
        const k = data.k;
        const open = parseFloat(k.o);
        const high = parseFloat(k.h);
        const low = parseFloat(k.l);
        const close = parseFloat(k.c);
        const volume = parseFloat(k.v);
        if (!Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close)) {
          return null;
        }
        return {
          type: 'kline',
          exchange: 'binance',
          symbol: data.s || this.symbol.toUpperCase(),
          open,
          high,
          low,
          close,
          volume: Number.isFinite(volume) ? volume : 0,
          time: Number(k.t) || Date.now(),
          isClosed: !!k.x
        };
      }
    }

    // 2. Bybit format
    if (typeof msg.topic === 'string') {
      if (msg.topic.startsWith('publicTrade')) {
        if (!Array.isArray(msg.data) || msg.data.length === 0 || !msg.data[0] || typeof msg.data[0] !== 'object') {
          return null;
        }
        const d = msg.data[0];
        const price = parseFloat(d.p);
        const size = parseFloat(d.v);
        if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(size) || size <= 0) {
          return null;
        }
        return {
          type: 'trade',
          exchange: 'bybit',
          symbol: d.s || this.symbol.toUpperCase(),
          price,
          size,
          side: (d.S && typeof d.S === 'string') ? d.S.toLowerCase() : 'buy',
          time: Number(d.T || msg.ts) || Date.now(),
          tradeId: d.i || ''
        };
      } else if (msg.topic.startsWith('orderbook')) {
        const d = (msg.data && typeof msg.data === 'object') ? msg.data : {};
        const rawBids = Array.isArray(d.b) ? d.b : [];
        const rawAsks = Array.isArray(d.a) ? d.a : [];

        const bids = [];
        for (const item of rawBids) {
          if (Array.isArray(item) && item.length >= 2) {
            const p = parseFloat(item[0]);
            const q = parseFloat(item[1]);
            if (Number.isFinite(p) && p > 0 && Number.isFinite(q) && q >= 0) {
              bids.push([p, q]);
            }
          }
        }

        const asks = [];
        for (const item of rawAsks) {
          if (Array.isArray(item) && item.length >= 2) {
            const p = parseFloat(item[0]);
            const q = parseFloat(item[1]);
            if (Number.isFinite(p) && p > 0 && Number.isFinite(q) && q >= 0) {
              asks.push([p, q]);
            }
          }
        }

        return {
          type: 'depth',
          exchange: 'bybit',
          symbol: d.s || this.symbol.toUpperCase(),
          bids,
          asks,
          seq: Number(d.u || msg.cts) || 0,
          time: Number(msg.ts) || Date.now()
        };
      }
    }

    return null;
  }

  /**
   * Ingest normalized trade into ring buffer
   */
  pushTradeToRingBuffer(trade) {
    if (!trade) return;
    this.tradeRingBuffer[this.ringBufferHead] = trade;
    this.ringBufferHead = (this.ringBufferHead + 1) % this.ringBufferSize;
  }

  /**
   * Dispatch parsed message to registered handler callbacks
   */
  handleEvent(normalized) {
    if (!normalized || typeof normalized !== 'object') return;
    this.lastMessageTime = Date.now();

    if (normalized.type === 'trade') {
      this.pushTradeToRingBuffer(normalized);
      this.onTrade(normalized);
    } else if (normalized.type === 'depth') {
      // Sequence gap check
      if (this.lastSeq > 0 && normalized.seq > 0 && normalized.seq > this.lastSeq + 1) {
        const gap = normalized.seq - this.lastSeq - 1;
        this.onStatus({
          status: 'seq_gap',
          detail: `Seq gap: ${this.lastSeq} -> ${normalized.seq} (${gap} missing updates)`,
          lastSeq: this.lastSeq,
          currentSeq: normalized.seq,
          gap
        });
      }
      if (normalized.seq > 0) {
        this.lastSeq = normalized.seq;
      }
      this.onDepth(normalized);
    } else if (normalized.type === 'kline') {
      this.onKline(normalized);
    }
  }

  /**
   * Connect to WebSocket live stream (supports Mock / Real ws)
   */
  connect(WebSocketImpl = null) {
    this.isManualDisconnect = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const WS = WebSocketImpl || (typeof WebSocket !== 'undefined' ? WebSocket : null);
    if (!WS) {
      throw new Error('WebSocket implementation not found. Pass WebSocket in Node.js.');
    }

    const config = this.getSubscribeConfig();
    try {
      this.ws = new WS(config.url);
      this.ws.onopen = () => {
        this.connected = true;
        this.onStatus({ status: 'connected', url: config.url });
        if (config.subscribePayload && this.ws && typeof this.ws.send === 'function') {
          try {
            this.ws.send(config.subscribePayload);
          } catch (sendErr) {
            this.onError(sendErr);
          }
        }
        this.startHeartbeat();

        // Reset reconnect attempts count only after connection has remained stable
        if (this.reconnectResetTimer) clearTimeout(this.reconnectResetTimer);
        this.reconnectResetTimer = setTimeout(() => {
          if (this.connected) {
            this.reconnectAttempts = 0;
          }
        }, 3000);
      };

      this.ws.onmessage = (event) => {
        const data = event ? event.data : null;
        const norm = this.parseMessage(data);
        if (norm) {
          this.handleEvent(norm);
        }
      };

      this.ws.onerror = (err) => {
        this.onError(err);
      };

      this.ws.onclose = () => {
        this.connected = false;
        if (this.reconnectResetTimer) {
          clearTimeout(this.reconnectResetTimer);
          this.reconnectResetTimer = null;
        }
        this.stopHeartbeat();
        this.onStatus({ status: 'disconnected' });
        if (!this.isManualDisconnect) {
          this.scheduleReconnect(WS);
        }
      };
    } catch (err) {
      this.onError(err);
      if (!this.isManualDisconnect) {
        this.scheduleReconnect(WS);
      }
    }
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.connected && this.ws) {
        if (this.exchange === 'bybit' && typeof this.ws.send === 'function') {
          try {
            this.ws.send(JSON.stringify({ op: 'ping' }));
          } catch (e) {
            this.onError(e);
          }
        }
      }
    }, 15000);
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  scheduleReconnect(WS) {
    if (this.isManualDisconnect) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempts++;
    const delay = Math.min(100 * Math.pow(2, this.reconnectAttempts), this.maxReconnectDelay);
    this.onStatus({ status: 'reconnecting', attempt: this.reconnectAttempts, delayMs: delay });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.isManualDisconnect) {
        this.connect(WS);
      }
    }, delay);
  }

  disconnect() {
    this.isManualDisconnect = true;
    if (this.reconnectResetTimer) {
      clearTimeout(this.reconnectResetTimer);
      this.reconnectResetTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();
    if (this.ws) {
      try {
        if (typeof this.ws.close === 'function') {
          this.ws.close();
        }
      } catch {}
      this.ws = null;
    }
    this.connected = false;
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { LiveFeedClient, EXCHANGE_ENDPOINTS };
}
