'use strict';

const CHART_COLORS = {
  bg: '#131722',
  grid: '#1e222d',
  axisText: '#787b86',
  text: '#d1d4dc',
  up: '#089981',
  down: '#f23645',
  upFill: 'rgba(8,153,129,0.45)',
  downFill: 'rgba(242,54,69,0.45)',
  crosshair: '#758696',
  lastLine: 'rgba(150,160,180,0.55)',
};

function niceTicks(min, max, count) {
  if (!(max > min)) return [min];
  const span = max - min;
  const raw = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm >= 5 ? 5 : norm >= 2.5 ? 2.5 : norm >= 2 ? 2 : 1) * mag;
  const ticks = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) {
    ticks.push(v);
  }
  return ticks;
}

function fmtPrice(p) {
  const a = Math.abs(p);
  if (a >= 10000) return p.toFixed(0);
  if (a >= 100) return p.toFixed(2);
  if (a >= 1) return p.toFixed(3);
  return p.toFixed(5);
}

function fmtVol(v) {
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K';
  return String(v);
}

function fmtTime(sec, tfMinutes) {
  const d = new Date(sec * 1000);
  const p = (n) => String(n).padStart(2, '0');
  const day = `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  if (tfMinutes >= 1440) return day;
  return `${day} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

class CandleChart {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.data = [];
    this.timeframeMin = 60;
    this.reveal = Infinity; // 재생 시 점진적으로 증가
    this.view = { start: 0, count: 0 };
    this.yMin = 0;
    this.yMax = 1;
    this.yTMin = 0;
    this.yTMax = 1;
    this.vMax = 1;
    this.crosshair = null;
    this.dragging = null;
    this.locked = false; // 재생 중 뷰 조작 잠금
    this.forming = null; // { index, points(Float32Array), progress } — 그려지는 중인 바
    this.markType = 'candle'; // 'candle' | 'line'
    this.depthSnaps = null;
    this.showDepth = false;
    this._needs = true;
    this.onViewport = null; // 뷰 변경 콜백 (배지 갱신용)
    this._lastViewKey = '';

    this._bind();
    this._resize();
    new ResizeObserver(() => {
      this._resize();
      this.invalidate();
    }).observe(canvas.parentElement);

    const loop = () => {
      const animating = this._tickY();
      if (animating || this._needs || this.crosshair) {
        this.render();
        this._needs = false;
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  setData(candles, timeframeMin) {
    this.data = candles;
    this.timeframeMin = timeframeMin;
    this.reveal = Infinity;
    this.fitView();
  }

  setReveal(n) {
    this.reveal = n;
    this.view.start = 0;
    this.view.count = Math.max(10, this.data.length);
    // target만 갱신하고 lerp로 따라가게 → 재생 중 부드러운 자동 스케일
    this._updateScaleTargets(false);
    this.invalidate();
  }

  /* 리플레이 중 "그려지는 중"인 바의 틱 경로 (points: 가격 배열, progress 0..1) */
  setForming(index, points, progress) {
    if (index === null || !points || !points.length) {
      if (this.forming) {
        this.forming = null;
        this.invalidate();
      }
      return;
    }
    this.forming = { index, points, progress };
    this._needs = true;
  }

  setMarkType(t) {
    const v = t === 'line' ? 'line' : 'candle';
    if (v !== this.markType) {
      this.markType = v;
      this.invalidate();
    }
  }

  setDepthSnaps(snaps) { this.depthSnaps = snaps; this.invalidate(); }
  toggleDepth(on) { this.showDepth = !!on; this.invalidate(); }

  fitView() {
    this.view.start = 0;
    this.view.count = Math.max(10, this.data.length);
    this._updateScaleTargets(true);
    this.invalidate();
    this._emitView();
  }

  invalidate() {
    this._needs = true;
  }

  _resize() {
    const rect = this.canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.w = Math.max(50, rect.width);
    this.h = Math.max(50, rect.height);
    this.canvas.width = Math.round(this.w * dpr);
    this.canvas.height = Math.round(this.h * dpr);
    this.canvas.style.width = this.w + 'px';
    this.canvas.style.height = this.h + 'px';
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  _layout() {
    const padR = 70;
    const padB = 26;
    const padT = 12;
    const padL = 4;
    const plotW = this.w - padL - padR;
    const plotH = this.h - padT - padB;
    const volH = plotH * 0.16;
    const priceH = plotH - volH - 14;
    return { padL, padR, padT, padB, plotW, plotH, volH, priceH };
  }

  xOf(i) {
    const L = this._layout();
    const bw = L.plotW / this.view.count;
    return L.padL + (i - this.view.start + 0.5) * bw;
  }

  indexOfX(x) {
    const L = this._layout();
    const bw = L.plotW / this.view.count;
    return this.view.start + (x - L.padL) / bw - 0.5;
  }

  yPrice(p) {
    const L = this._layout();
    const span = this.yMax - this.yMin || 1;
    return L.padT + ((this.yMax - p) / span) * L.priceH;
  }

  priceAtY(y) {
    const L = this._layout();
    return this.yMax - ((y - L.padT) / L.priceH) * (this.yMax - this.yMin);
  }

  _visibleRange() {
    const i0 = Math.max(0, Math.floor(this.view.start));
    const i1 = Math.min(this.reveal - 1, Math.ceil(this.view.start + this.view.count), this.data.length - 1);
    return [i0, i1];
  }

  _updateScaleTargets(snap) {
    const [i0, i1] = this._visibleRange();
    let lo = Infinity;
    let hi = -Infinity;
    let vm = 0;
    for (let i = i0; i <= i1; i++) {
      const c = this.data[i];
      if (!c) continue;
      if (c.l < lo) lo = c.l;
      if (c.h > hi) hi = c.h;
      if (c.v > vm) vm = c.v;
    }
    if (!isFinite(lo) || !isFinite(hi)) return;
    const padP = (hi - lo) * 0.08 || hi * 0.01 || 1;
    this.yTMin = lo - padP;
    this.yTMax = hi + padP;
    this.vMax = vm || 1;
    if (snap) {
      this.yMin = this.yTMin;
      this.yMax = this.yTMax;
    }
  }

  _tickY() {
    const k = 0.25;
    const dMin = this.yTMin - this.yMin;
    const dMax = this.yTMax - this.yMax;
    const tol = (this.yTMax - this.yTMin) * 0.001 + 1e-9;
    if (Math.abs(dMin) < tol && Math.abs(dMax) < tol) {
      this.yMin = this.yTMin;
      this.yMax = this.yTMax;
      return false;
    }
    this.yMin += dMin * k;
    this.yMax += dMax * k;
    return true;
  }

  render() {
    const ctx = this.ctx;
    const L = this._layout();
    ctx.fillStyle = CHART_COLORS.bg;
    ctx.fillRect(0, 0, this.w, this.h);
    if (!this.data.length) return;

    this._updateScaleTargets(false);

    // 격자 + 가격 축
    ctx.font = '11px -apple-system, "SF Pro Text", "Apple SD Gothic Neo", sans-serif';
    const pticks = niceTicks(this.yMin, this.yMax, Math.max(3, L.priceH / 55));
    ctx.strokeStyle = CHART_COLORS.grid;
    ctx.fillStyle = CHART_COLORS.axisText;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const t of pticks) {
      const y = Math.round(this.yPrice(t)) + 0.5;
      ctx.moveTo(L.padL, y);
      ctx.lineTo(L.padL + L.plotW, y);
      ctx.fillText(fmtPrice(t), L.padL + L.plotW + 8, y + 4);
    }
    // 시간 축 (전체 창 기준으로 간격 고정 — 재생 초반에도 안정적)
    const [i0, i1] = this._visibleRange();
    const tickEvery = Math.max(1, Math.ceil(this.view.count / 7));
    for (let i = Math.ceil(i0 / tickEvery) * tickEvery; i <= i1; i += tickEvery) {
      const x = Math.round(this.xOf(i)) + 0.5;
      ctx.moveTo(x, L.padT);
      ctx.lineTo(x, L.padT + L.plotH);
      const lx = Math.max(L.padL + 2, Math.min(this.w - 60, x - 26));
      ctx.fillText(fmtTime(this.data[i].time, this.timeframeMin), lx, this.h - 8);
    }
    ctx.stroke();

    // 볼륨
    const volBase = L.padT + L.plotH;
    const bw = L.plotW / this.view.count;
    const cw = Math.max(1, bw * 0.62);
    for (let i = i0; i <= i1; i++) {
      const c = this.data[i];
      const x = this.xOf(i);
      const hgt = (c.v / this.vMax) * L.volH;
      ctx.fillStyle = c.c >= c.o ? CHART_COLORS.upFill : CHART_COLORS.downFill;
      ctx.fillRect(x - cw / 2, volBase - hgt, cw, hgt);
    }

    // 캔들 or 라인
    if (this.markType === 'line') {
      /* 종가 라인 + 은은한 면적 */
      ctx.beginPath();
      for (let i = i0; i <= i1; i++) {
        const x = this.xOf(i);
        const py = this.yPrice(this.data[i].c);
        if (i === i0) ctx.moveTo(x, py);
        else ctx.lineTo(x, py);
      }
      const areaBot = L.padT + L.priceH;
      if (i1 > i0) {
        ctx.save();
        ctx.lineTo(this.xOf(i1), areaBot);
        ctx.lineTo(this.xOf(i0), areaBot);
        ctx.closePath();
        const grad = ctx.createLinearGradient(0, L.padT, 0, areaBot);
        grad.addColorStop(0, 'rgba(79,124,255,0.20)');
        grad.addColorStop(1, 'rgba(79,124,255,0.02)');
        ctx.fillStyle = grad;
        ctx.fill();
        ctx.restore();

        ctx.strokeStyle = '#4f7cff';
        ctx.lineWidth = Math.min(2, Math.max(1.2, bw * 0.10));
        ctx.lineJoin = 'round';
        ctx.beginPath();
        for (let i = i0; i <= i1; i++) {
          const x = this.xOf(i);
          const py = this.yPrice(this.data[i].c);
          if (i === i0) ctx.moveTo(x, py);
          else ctx.lineTo(x, py);
        }
        ctx.stroke();
        // 재생 중: 현재 바의 틱 경로를 라인 연장으로
        if (this.forming && this.forming.index === i1 + 1) {
          const fm = this.forming;
          const denom = Math.max(1, fm.points.length - 1);
          const nPts = Math.max(2, Math.ceil(fm.points.length * fm.progress));
          const x0 = this.xOf(fm.index) - bw / 2;
          ctx.strokeStyle = '#4f7cff';
          ctx.lineWidth = Math.min(2, Math.max(1.2, bw * 0.10));
          ctx.beginPath();
          ctx.moveTo(this.xOf(i1), this.yPrice(this.data[i1].c));
          for (let k = 0; k < nPts; k++) {
            ctx.lineTo(x0 + bw * (k / denom), this.yPrice(fm.points[k]));
          }
          ctx.stroke();
        }
      }
    } else {
      for (let i = i0; i <= i1; i++) {
        const c = this.data[i];
        const x = this.xOf(i);
        const col = c.c >= c.o ? CHART_COLORS.up : CHART_COLORS.down;
        const yH = this.yPrice(c.h);
        const yL = this.yPrice(c.l);
        const yO = this.yPrice(c.o);
        const yC = this.yPrice(c.c);
        ctx.strokeStyle = col;
        ctx.lineWidth = Math.min(2, Math.max(1, bw * 0.12));
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, yH);
        ctx.lineTo(Math.round(x) + 0.5, yL);
        ctx.stroke();
        const top = Math.min(yO, yC);
        const bh2 = Math.max(1, Math.abs(yC - yO));
        ctx.fillStyle = col;
        ctx.fillRect(x - cw / 2, top, cw, bh2);
      }
    }

    // 장부 깊이 프로파일: 마지막 확정 바의 잔량(파랑/빨강) + 매물대 메모리(주황)
    if (this.showDepth && this.depthSnaps && this.data.length) {
      const si = Math.min(
        Math.min(this.reveal, this.data.length) - 1,
        this.depthSnaps.length - 1);
      const snap = this.depthSnaps[Math.max(0, si)];
      if (snap && snap.p && snap.p.length) {
        let maxQ = 0, maxM = 0;
        for (let k = 0; k < snap.q.length; k++) {
          if (snap.q[k] > maxQ) maxQ = snap.q[k];
          if (snap.m[k] > maxM) maxM = snap.m[k];
        }
        const maxW = Math.min(90, L.plotW * 0.20);
        const half = snap.half;
        for (let k = 0; k < snap.p.length; k++) {
          const y = this.yPrice(snap.p[k]);
          if (y < L.padT - 3 || y > L.padT + L.priceH + 3) continue;
          const wq = (snap.q[k] / (maxQ || 1)) * maxW;
          ctx.fillStyle = k < half ? 'rgba(8,153,129,0.30)' : 'rgba(242,54,69,0.30)';
          ctx.fillRect(L.padL + L.plotW - wq, y - 2, wq, 4);
          const wm = (snap.m[k] / (maxM || 1)) * maxW;
          if (wm > 2) {
            ctx.fillStyle = 'rgba(255,165,0,0.30)';
            ctx.fillRect(L.padL + L.plotW - wm, y - 1, wm, 2);
          }
        }
      }
    }

    // 마지막 가격 라인 (틱 진행 중엔 경로의 현재가)
    let lastPrice = null;
    let lastCol = CHART_COLORS.up;
    if (this.forming && this.forming.index < this.data.length) {
      const pts = this.forming.points;
      const ni = Math.max(0, Math.ceil(pts.length * this.forming.progress) - 1);
      lastPrice = pts[ni];
      lastCol = lastPrice >= pts[0] ? CHART_COLORS.up : CHART_COLORS.down;
    } else {
      const lastIdx = Math.min(this.reveal, this.data.length) - 1;
      if (lastIdx >= 0) {
        const lc = this.data[lastIdx];
        lastPrice = lc.c;
        lastCol = lc.c >= lc.o ? CHART_COLORS.up : CHART_COLORS.down;
      }
    }
    if (lastPrice !== null) {
      const y = this.yPrice(lastPrice);
      if (y > L.padT && y < L.padT + L.priceH) {
        ctx.strokeStyle = CHART_COLORS.lastLine;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(L.padL, y + 0.5);
        ctx.lineTo(L.padL + L.plotW, y + 0.5);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = lastCol;
        const label = fmtPrice(lastPrice);
        const tw = ctx.measureText(label).width;
        ctx.fillRect(L.padL + L.plotW + 4, y - 9, tw + 12, 18);
        ctx.fillStyle = '#fff';
        ctx.fillText(label, L.padL + L.plotW + 10, y + 4);
      }
    }

    // 그려지는 중인 바: 틱 경로 폴리라인
    if (this.forming) {
      const fm = this.forming;
      if (fm.index >= i0 && fm.index <= i1 + 1 && fm.progress > 0) {
        const x0 = this.xOf(fm.index) - bw / 2;
        const x1 = this.xOf(fm.index) + bw / 2;
        const denom = Math.max(1, fm.points.length - 1);
        const nPts = Math.max(2, Math.ceil(fm.points.length * fm.progress));
        ctx.strokeStyle = 'rgba(209,212,220,0.9)';
        ctx.lineWidth = Math.min(1.5, Math.max(0.8, bw * 0.08));
        ctx.beginPath();
        for (let k = 0; k < nPts; k++) {
          const px = x0 + ((x1 - x0) * k) / denom;
          const py = this.yPrice(fm.points[k]);
          if (k === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
        // 현재가 점
        const tipX = x0 + ((x1 - x0) * (nPts - 1)) / denom;
        const tipY = this.yPrice(fm.points[nPts - 1]);
        ctx.fillStyle = '#d1d4dc';
        ctx.beginPath();
        ctx.arc(tipX, tipY, Math.max(1.5, Math.min(3, bw * 0.25)), 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 크로스헤어
    if (this.crosshair) this._renderCrosshair(L);
  }

  _renderCrosshair(L) {
    const ctx = this.ctx;
    const { x, y } = this.crosshair;
    if (x < L.padL || x > L.padL + L.plotW) return;
    ctx.strokeStyle = CHART_COLORS.crosshair;
    ctx.setLineDash([4, 3]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, L.padT);
    ctx.lineTo(Math.round(x) + 0.5, L.padT + L.plotH);
    ctx.moveTo(L.padL, Math.round(y) + 0.5);
    ctx.lineTo(L.padL + L.plotW, Math.round(y) + 0.5);
    ctx.stroke();
    ctx.setLineDash([]);

    // 가격 태그
    const p = this.priceAtY(y);
    const label = fmtPrice(p);
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = '#363a45';
    ctx.fillRect(L.padL + L.plotW + 4, y - 9, tw + 12, 18);
    ctx.fillStyle = CHART_COLORS.text;
    ctx.fillText(label, L.padL + L.plotW + 10, y + 4);

    // OHLCV 범례
    const idx = Math.round(this.indexOfX(x));
    if (idx >= 0 && idx < Math.min(this.reveal, this.data.length)) {
      const c = this.data[idx];
      const chg = ((c.c - c.o) / c.o) * 100;
      const col = c.c >= c.o ? CHART_COLORS.up : CHART_COLORS.down;
      const parts = [
        ['O', fmtPrice(c.o)],
        ['H', fmtPrice(c.h)],
        ['L', fmtPrice(c.l)],
        ['C', fmtPrice(c.c)],
        ['', `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`],
        ['V', fmtVol(c.v)],
      ];
      let cx = L.padL + 10;
      const cy = L.padT + 14;
      ctx.textAlign = 'left';
      for (const [k, v] of parts) {
        if (k) {
          ctx.fillStyle = CHART_COLORS.axisText;
          ctx.fillText(k, cx, cy);
          cx += ctx.measureText(k + ' ').width;
        }
        ctx.fillStyle = k === '' ? col : CHART_COLORS.text;
        ctx.fillText(v, cx, cy);
        cx += ctx.measureText(v + '  ').width;
      }
    }
  }

  _emitView() {
    const k = this.view.start.toFixed(2) + ':' + this.view.count.toFixed(2);
    if (k !== this._lastViewKey) {
      this._lastViewKey = k;
      if (this.onViewport) this.onViewport(this.view, this.data.length);
    }
  }

  _clampView() {
    const n = this.data.length;
    this.view.count = Math.min(n, Math.max(10, this.view.count));
    this.view.start = Math.max(0, Math.min(n - this.view.count, this.view.start));
    this._emitView();
  }

  _bind() {
    const cv = this.canvas;
    cv.addEventListener('wheel', (e) => {
      if (this.locked) return;
      e.preventDefault();
      const f = e.deltaY > 0 ? 1.18 : 1 / 1.18;
      const anchor = this.indexOfX(e.offsetX);
      this.view.start = anchor - (anchor - this.view.start) * f;
      this.view.count *= f;
      this._clampView();
      this.invalidate();
    }, { passive: false });

    cv.addEventListener('mousedown', (e) => {
      if (this.locked) return;
      this.dragging = { x: e.clientX, start: this.view.start };
      cv.style.cursor = 'grabbing';
    });
    window.addEventListener('mousemove', (e) => {
      if (this.dragging) {
        const L = this._layout();
        const bw = L.plotW / this.view.count;
        this.view.start = this.dragging.start - (e.clientX - this.dragging.x) / bw;
        this._clampView();
      }
      const rect = cv.getBoundingClientRect();
      const inside =
        e.clientX >= rect.left && e.clientX <= rect.right &&
        e.clientY >= rect.top && e.clientY <= rect.bottom;
      this.crosshair = inside
        ? { x: e.clientX - rect.left, y: e.clientY - rect.top }
        : null;
      this.invalidate();
    });
    window.addEventListener('mouseup', () => {
      this.dragging = null;
      cv.style.cursor = 'crosshair';
    });
    cv.addEventListener('mouseleave', () => {
      if (!this.dragging) this.crosshair = null;
      this.invalidate();
    });
    cv.addEventListener('dblclick', () => this.fitView());
    cv.style.cursor = 'crosshair';

    // 터치: 핀치 줌 + 드래그 팬
    let pinch = null;
    cv.addEventListener('touchstart', (e) => {
      if (this.locked) return;
      if (e.touches.length === 2) {
        pinch = { dist: Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY), count: this.view.count };
      } else if (e.touches.length === 1) {
        this.dragging = { x: e.touches[0].clientX, start: this.view.start };
      }
    }, { passive: true });
    cv.addEventListener('touchmove', (e) => {
      if (pinch && e.touches.length === 2) {
        const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
        this.view.count = pinch.count * (pinch.dist / Math.max(1, d));
        this._clampView();
        this.invalidate();
      } else if (this.dragging && e.touches.length === 1) {
        const L = this._layout();
        const bw = L.plotW / this.view.count;
        this.view.start = this.dragging.start - (e.touches[0].clientX - this.dragging.x) / bw;
        this._clampView();
        this.invalidate();
      }
    }, { passive: true });
    cv.addEventListener('touchend', () => { pinch = null; this.dragging = null; });
  }
}
