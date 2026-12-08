import { encodeAudio } from './audio.js';

self.onmessage = (e) => {
  const { bits, options } = e.data;
  try {
    let last = 0;
    const blob = encodeAudio(bits, {
      ...options,
      onProgress: (p) => {
        if (p - last >= 0.01 || p === 1) { last = p; self.postMessage({ type: 'progress', value: p }); }
      },
    });
    self.postMessage({ type: 'done', blob });
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err && err.message ? err.message : err) });
  }
};
