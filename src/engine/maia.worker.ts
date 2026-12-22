/// <reference lib="webworker" />
import * as ort from 'onnxruntime-web/wasm';
import { createMaia, sampleMove, type Maia } from '@indiefoundry/maia2-onnx';
import { createSchemaAdaptiveMaiaSession } from './maiaAdapter';

type MaiaWorkerRequest =
  | { type: 'init'; buffer: ArrayBuffer; ortBaseUrl: string }
  | { type: 'predict'; id: number; fen: string; eloSelf: number; eloOppo: number }
  | { type: 'sample'; id: number; fen: string; eloSelf: number; eloOppo: number; temperature?: number; topK?: number };

let maia: Maia | null = null;
let taskQueue: Promise<void> = Promise.resolve();

function post(msg: unknown) {
  (self as DedicatedWorkerGlobalScope).postMessage(msg);
}

async function handleMessage(msg: MaiaWorkerRequest): Promise<void> {
  if (msg.type === 'init') {
    try {
      // Single-threaded WASM SIMD — avoids SharedArrayBuffer/COOP headers on iPadOS Safari & GitHub Pages.
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = false;
      ort.env.wasm.wasmPaths = msg.ortBaseUrl;

      const rawSession = await ort.InferenceSession.create(new Uint8Array(msg.buffer), {
        executionProviders: ['wasm'],
      });
      const adaptedSession = createSchemaAdaptiveMaiaSession(rawSession);
      maia = createMaia({
        session: adaptedSession as Parameters<typeof createMaia>[0]['session'],
        Tensor: ort.Tensor as unknown as Parameters<typeof createMaia>[0]['Tensor'],
      });
      post({ type: 'ready' });
    } catch (err) {
      maia = null;
      post({
        type: 'init_error',
        error: err instanceof Error ? err.message : 'Failed to initialize Maia-2 ONNX runtime',
      });
    }
    return;
  }

  if (!maia) {
    post({ type: 'error', id: msg.id, error: 'Maia-2 worker not initialized' });
    return;
  }

  if (msg.type === 'predict') {
    try {
      const pred = await maia.predict(msg.fen, msg.eloSelf, msg.eloOppo);
      post({
        type: 'prediction',
        id: msg.id,
        moves: pred.moves.slice(0, 16).map((m) => ({ uci: m.uci, prob: m.p })),
        winProb: pred.winProb,
        sideToMoveWinProb: pred.sideToMoveWinProb,
      });
    } catch (err) {
      post({
        type: 'error',
        id: msg.id,
        error: err instanceof Error ? err.message : 'Maia-2 prediction failed',
      });
    }
    return;
  }

  if (msg.type === 'sample') {
    try {
      const pred = await maia.predict(msg.fen, msg.eloSelf, msg.eloOppo);
      const picked = sampleMove(pred, {
        temperature: msg.temperature ?? 0.9,
        topK: msg.topK ?? 6,
      });
      post({
        type: 'sampled',
        id: msg.id,
        uci: picked.uci,
        prob: picked.p,
      });
    } catch (err) {
      post({
        type: 'error',
        id: msg.id,
        error: err instanceof Error ? err.message : 'Maia-2 move sampling failed',
      });
    }
  }
}

// Strictly serialize ONNX Runtime InferenceSession calls to prevent "Session already started" crashes.
self.onmessage = (event: MessageEvent<MaiaWorkerRequest>) => {
  const msg = event.data;
  if (!msg) return;
  taskQueue = taskQueue.then(() => handleMessage(msg)).catch(() => undefined);
};
