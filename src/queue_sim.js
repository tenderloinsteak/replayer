'use strict';

/**
 * ============================================================================
 * QueueMatchingEngine — Microstructure L2/L3 FIFO Queue Priority Matching
 * ============================================================================
 * 
 * Simulates realistic limit order execution in the order book queue:
 * - Tracks volume ahead in FIFO queue at price level P: Q(P)
 * - Depletes queue ahead on executed trades at level P
 * - Degrades queue ahead on estimated order cancellations (cancellation intensity)
 * - Guarantees full fill when price trades through the order price
 * - Calculates maker/taker fees and realized slippage vs arrival mid-price.
 */

class QueueMatchingEngine {
  constructor(options = {}) {
    this.makerFeeRate = options.makerFeeRate !== undefined ? options.makerFeeRate : 0.0002; // 0.02% maker
    this.takerFeeRate = options.takerFeeRate !== undefined ? options.takerFeeRate : 0.0005; // 0.05% taker
    this.cancelDecayRate = options.cancelDecayRate !== undefined ? options.cancelDecayRate : 0.15; // 15% cancellation decay

    this.activeOrders = new Map(); // orderId -> Order
    this.orderHistory = [];
    this.orderCounter = 0;
  }

  /**
   * Submit a new resting limit order with queue position tracking
   */
  placeLimitOrder(side, price, qty, currentDepth = { bids: [], asks: [] }, arrivalMid = null) {
    if (side !== 'buy' && side !== 'sell') {
      throw new Error(`Invalid order side: ${side}. Must be 'buy' or 'sell'.`);
    }
    const numPrice = Number(price);
    const numQty = Number(qty);
    if (!Number.isFinite(numPrice) || numPrice <= 0 || !Number.isFinite(numQty) || numQty <= 0) {
      throw new Error(`Invalid order price (${price}) or qty (${qty}). Must be positive numbers.`);
    }

    this.orderCounter++;
    const orderId = `ord_${this.orderCounter}`;

    // 1. Calculate volume ahead at this price level
    let queueAhead = 0;
    const depth = currentDepth || { bids: [], asks: [] };
    const levels = (side === 'buy' ? depth.bids : depth.asks) || [];
    if (Array.isArray(levels)) {
      for (const item of levels) {
        if (Array.isArray(item) && item.length >= 2) {
          const lvlPx = Number(item[0]);
          const lvlQty = Number(item[1]);
          if (Number.isFinite(lvlPx) && Math.abs(lvlPx - numPrice) < 1e-6 && Number.isFinite(lvlQty) && lvlQty > 0) {
            queueAhead = lvlQty;
            break;
          }
        }
      }
    }

    const numArrivalMid = Number.isFinite(Number(arrivalMid)) && Number(arrivalMid) > 0 ? Number(arrivalMid) : numPrice;

    const order = {
      id: orderId,
      side,
      price: numPrice,
      qty: numQty,
      remainingQty: numQty,
      queueAhead,
      initialQueueAhead: queueAhead,
      arrivalMid: numArrivalMid,
      status: 'open',
      createdAt: Date.now(),
      fills: []
    };

    this.activeOrders.set(orderId, order);
    return order;
  }

  /**
   * Process a live or synthetic trade print against resting limit orders
   */
  onTradePrint(trade) {
    if (!trade || typeof trade !== 'object') return;

    const tradePrice = Number(trade.price);
    const tradeSize = Number(trade.size);
    const tradeSide = trade.side; // 'buy' or 'sell' (taker direction)

    if (!Number.isFinite(tradePrice) || tradePrice <= 0 || !Number.isFinite(tradeSize) || tradeSize <= 0) {
      return;
    }
    if (tradeSide !== 'buy' && tradeSide !== 'sell') {
      return;
    }
    if (this.activeOrders.size === 0) {
      return;
    }

    const tradeTime = Number(trade.time) || Date.now();

    for (const [orderId, order] of this.activeOrders.entries()) {
      if (order.status !== 'open') continue;

      if (order.side === 'buy' && tradeSide === 'sell') {
        // Taker sell hitting bids
        if (tradePrice < order.price) {
          // Swept through our limit price -> Immediate Full Fill
          this.executeFill(order, order.remainingQty, order.price, tradeTime);
        } else if (Math.abs(tradePrice - order.price) < 1e-6) {
          // Traded at our limit price
          if (order.queueAhead > 0) {
            const consumed = Math.min(order.queueAhead, tradeSize);
            order.queueAhead -= consumed;
            const remainingTrade = tradeSize - consumed;
            if (remainingTrade > 0 && order.queueAhead <= 0) {
              const fillAmt = Math.min(order.remainingQty, remainingTrade);
              this.executeFill(order, fillAmt, order.price, tradeTime);
            }
          } else {
            const fillAmt = Math.min(order.remainingQty, tradeSize);
            this.executeFill(order, fillAmt, order.price, tradeTime);
          }
        }
      } else if (order.side === 'sell' && tradeSide === 'buy') {
        // Taker buy hitting asks
        if (tradePrice > order.price) {
          // Swept through our limit price -> Immediate Full Fill
          this.executeFill(order, order.remainingQty, order.price, tradeTime);
        } else if (Math.abs(tradePrice - order.price) < 1e-6) {
          if (order.queueAhead > 0) {
            const consumed = Math.min(order.queueAhead, tradeSize);
            order.queueAhead -= consumed;
            const remainingTrade = tradeSize - consumed;
            if (remainingTrade > 0 && order.queueAhead <= 0) {
              const fillAmt = Math.min(order.remainingQty, remainingTrade);
              this.executeFill(order, fillAmt, order.price, tradeTime);
            }
          } else {
            const fillAmt = Math.min(order.remainingQty, tradeSize);
            this.executeFill(order, fillAmt, order.price, tradeTime);
          }
        }
      }
    }
  }

  /**
   * Apply realistic cancellation degradation to queue ahead
   */
  onDepthUpdate(depth) {
    if (!depth || typeof depth !== 'object' || this.activeOrders.size === 0) return;
    for (const [orderId, order] of this.activeOrders.entries()) {
      if (order.status !== 'open') continue;
      // Natural cancellation decay of orders ahead in queue
      if (order.queueAhead > 0) {
        order.queueAhead *= (1.0 - this.cancelDecayRate * 0.1);
        if (order.queueAhead < 0.01) order.queueAhead = 0;
      }
    }
  }

  /**
   * Execute a partial or full fill on an order
   */
  executeFill(order, fillQty, fillPrice, time) {
    const numFillQty = Number(fillQty);
    const numFillPrice = Number(fillPrice);
    if (!Number.isFinite(numFillQty) || numFillQty <= 0 || !Number.isFinite(numFillPrice) || numFillPrice <= 0) {
      return;
    }

    const actualFillQty = Math.min(order.remainingQty, numFillQty);
    if (actualFillQty <= 0) return;

    const fee = actualFillQty * numFillPrice * this.makerFeeRate;
    const slippageBps = order.arrivalMid > 0
      ? ((order.arrivalMid - numFillPrice) / order.arrivalMid) * (order.side === 'buy' ? 10000 : -10000)
      : 0;

    const fillRecord = {
      price: numFillPrice,
      qty: actualFillQty,
      fee,
      slippageBps,
      time: time || Date.now()
    };

    order.fills.push(fillRecord);
    order.remainingQty = Math.max(0, order.remainingQty - actualFillQty);

    if (order.remainingQty <= 1e-7) {
      order.remainingQty = 0;
      order.status = 'filled';
      this.activeOrders.delete(order.id);
      this.orderHistory.push(order);
    }
  }

  cancelOrder(orderId) {
    const order = this.activeOrders.get(orderId);
    if (order && order.status === 'open') {
      order.status = 'cancelled';
      this.activeOrders.delete(orderId);
      this.orderHistory.push(order);
      return true;
    }
    return false;
  }

  getMetrics() {
    const filled = this.orderHistory.filter(o => o.status === 'filled');
    const totalFilled = filled.length;
    const avgSlippageBps = totalFilled > 0
      ? filled.reduce((acc, o) => acc + (o.fills[0] ? o.fills[0].slippageBps : 0), 0) / totalFilled
      : 0;
    return {
      activeCount: this.activeOrders.size,
      totalFilled,
      avgSlippageBps
    };
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { QueueMatchingEngine };
}
