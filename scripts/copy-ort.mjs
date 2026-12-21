import fs from 'node:fs';
import path from 'node:path';

const distDir = path.resolve('node_modules/onnxruntime-web/dist');
const outDir = path.resolve('public/ort');

const files = [
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm',
];

for (const name of files) {
  const src = path.join(distDir, name);
  if (!fs.existsSync(src)) {
    console.error('Missing onnxruntime-web file:', src);
    process.exit(1);
  }
}

fs.mkdirSync(outDir, { recursive: true });
for (const name of files) {
  fs.copyFileSync(path.join(distDir, name), path.join(outDir, name));
}

console.log('Copied ONNX Runtime Web WASM single-threaded SIMD -> public/ort/');
