// Main-thread client for analysis-worker.js. Falls back to running analysis inline where module
// workers are unavailable (slower, but still offline and correct).

import { getDictionary } from './dictionary.js';

let worker = null;
let workerFailed = false;
let nextId = 1;
const pending = new Map();

function getWorker() {
  if (worker || workerFailed) return worker;
  try {
    worker = new Worker(new URL('./analysis-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (event) => {
      const { id, progress, ok, result, error } = event.data || {};
      const req = pending.get(id);
      if (!req) return;
      if (progress) {
        req.onProgress?.(...progress);
        return;
      }
      pending.delete(id);
      if (req.timer) clearTimeout(req.timer);
      if (ok) req.resolve(result);
      else req.reject(new Error(error));
    };
    const failWorker = () => {
      const dead = worker;
      workerFailed = true;
      worker = null;
      try { dead?.terminate(); } catch { /* ignore */ }
      for (const [id, req] of pending) {
        pending.delete(id);
        if (req.timer) clearTimeout(req.timer);
        runInline(req.message, req.onProgress).then(req.resolve, req.reject);
      }
    };
    worker.onerror = failWorker;
    worker.onmessageerror = failWorker;
  } catch {
    workerFailed = true;
    worker = null;
  }
  return worker;
}

async function runInline(message, onProgress) {
  const { rankMoves, reviewGame } = await import('./analysis.js');
  const dict = await getDictionary(message.lexicon);
  if (message.type === 'best') return rankMoves(message.board, message.rack, dict).slice(0, message.limit ?? 5);
  if (message.type === 'review') return reviewGame(message.history, dict, { onProgress });
  throw new Error(`Unknown analysis message type: ${message.type}`);
}

const WORKER_TIMEOUT_MS = 60000;

function request(message, onProgress) {
  const w = getWorker();
  if (!w) return runInline(message, onProgress);
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const req = pending.get(id);
      if (!req) return;
      pending.delete(id);
      reject(new Error('Analysis timed out'));
    }, WORKER_TIMEOUT_MS);
    pending.set(id, { resolve, reject, onProgress, message, timer });
    try {
      w.postMessage({ ...message, id });
    } catch (err) {
      clearTimeout(timer);
      pending.delete(id);
      reject(err);
    }
  });
}

/** Top `limit` plays for a rack on a board, highest score first. */
export function findBestMoves(board, rack, lexicon, limit = 5) {
  return request({ type: 'best', board, rack, lexicon, limit });
}

/** Per-turn review of a finished game's history (see analysis.js reviewGame). */
export function reviewHistory(history, lexicon, onProgress) {
  return request({ type: 'review', history, lexicon }, onProgress);
}
