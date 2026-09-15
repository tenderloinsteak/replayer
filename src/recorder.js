'use strict';

class ChartRecorder {
  constructor() {
    this.rec = null;
    this.chunks = [];
    this.startTime = 0;
    this.supported = typeof MediaRecorder !== 'undefined' && !!HTMLCanvasElement.prototype.captureStream;
    this.onStop = null;
    this.onError = null;
  }

  static pickMime() {
    const candidates = [
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm',
      'video/mp4',
    ];
    for (const m of candidates) {
      if (MediaRecorder.isTypeSupported(m)) return m;
    }
    return '';
  }

  start(canvas, fps = 30) {
    if (!this.supported) throw new Error('이 브라우저는 화면 녹화를 지원하지 않습니다');
    const stream = canvas.captureStream(fps);
    const mime = ChartRecorder.pickMime();
    this.rec = new MediaRecorder(stream, {
      mimeType: mime || undefined,
      videoBitsPerSecond: 10_000_000,
    });
    this.chunks = [];
    this.startTime = performance.now();
    this.rec.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };
    this.rec.start(200);
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.rec || this.rec.state === 'inactive') return resolve(null);
      this.rec.onstop = () => {
        const mime = this.rec.mimeType || 'video/webm';
        const blob = new Blob(this.chunks, { type: mime });
        this.rec = null;
        resolve(blob);
      };
      this.rec.stop();
    });
  }

  elapsedSec() {
    return this.rec ? (performance.now() - this.startTime) / 1000 : 0;
  }
}
