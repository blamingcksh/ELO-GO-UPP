import fs from 'node:fs';
import path from 'node:path';

const binDir = path.resolve('node_modules/stockfish/bin');
const outDir = path.resolve('public/stockfish');

const jsSrc = path.join(binDir, 'stockfish-18-lite-single.js');
const wasmSrc = path.join(binDir, 'stockfish-18-lite-single.wasm');

if (!fs.existsSync(jsSrc) || !fs.existsSync(wasmSrc)) {
  console.error('Missing stockfish-18-lite-single files in', binDir);
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(jsSrc, path.join(outDir, 'stockfish.js'));
fs.copyFileSync(wasmSrc, path.join(outDir, 'stockfish.wasm'));

console.log('Copied Stockfish WASM single-threaded lite -> public/stockfish/');
