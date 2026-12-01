import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(rootDir, "public", "vad");

const filesToCopy = [
  {
    src: path.join(rootDir, "node_modules", "@ricky0123", "vad-web", "dist", "vad.worklet.bundle.min.js"),
    dest: path.join(outDir, "vad.worklet.bundle.min.js"),
  },
  {
    src: path.join(rootDir, "node_modules", "@ricky0123", "vad-web", "dist", "silero_vad_v5.onnx"),
    dest: path.join(outDir, "silero_vad_v5.onnx"),
  },
  {
    src: path.join(rootDir, "node_modules", "onnxruntime-web", "dist", "ort-wasm-simd-threaded.mjs"),
    dest: path.join(outDir, "ort-wasm-simd-threaded.mjs"),
  },
  {
    src: path.join(rootDir, "node_modules", "onnxruntime-web", "dist", "ort-wasm-simd-threaded.wasm"),
    dest: path.join(outDir, "ort-wasm-simd-threaded.wasm"),
  },
  {
    src: path.join(rootDir, "node_modules", "onnxruntime-web", "dist", "ort-wasm-simd-threaded.jsep.mjs"),
    dest: path.join(outDir, "ort-wasm-simd-threaded.jsep.mjs"),
  },
  {
    src: path.join(rootDir, "node_modules", "onnxruntime-web", "dist", "ort-wasm-simd-threaded.jsep.wasm"),
    dest: path.join(outDir, "ort-wasm-simd-threaded.jsep.wasm"),
  },
];

fs.mkdirSync(outDir, { recursive: true });

let copied = 0;
for (const { src, dest } of filesToCopy) {
  if (!fs.existsSync(src)) {
    console.warn(`[sync-vad-assets] Skipped missing source: ${path.relative(rootDir, src)}`);
    continue;
  }
  const srcStat = fs.statSync(src);
  const needsCopy =
    !fs.existsSync(dest) ||
    fs.statSync(dest).size !== srcStat.size;
  if (needsCopy) {
    fs.copyFileSync(src, dest);
    copied++;
  }
}

console.log(`[sync-vad-assets] Ready in public/vad (${copied} updated)`);
