/* おちゃこAI 画像生成ワーカー
 * 完全自作のクラス条件付け DDPM を onnxruntime-web で実行し、DDIM でサンプリングする。
 * 解像度は 64x64（img_<phase>.onnx）と 128x128（img128_<phase>.onnx・従来29クラスのみ）を
 * メッセージの res で切り替える。重みは Hugging Face からカテゴリ単位で読み込む。
 */
'use strict';

const HF_BASE = 'https://huggingface.co/tamasann/ochako-v3/resolve/main/';
let ortP = null;
const sessions = {}; // phase -> Promise<InferenceSession>

// ---- 乱数 (mulberry32 + Box-Muller、seed つき) ----
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function makeRandn(seed) {
  const rnd = mulberry32(seed);
  let spare = null;
  return function () {
    if (spare !== null) { const v = spare; spare = null; return v; }
    let u = 0;
    while (u === 0) u = rnd();
    const v = rnd();
    const r = Math.sqrt(-2.0 * Math.log(u));
    const th = 2.0 * Math.PI * v;
    spare = r * Math.sin(th);
    return r * Math.cos(th);
  };
}

// ---- 拡散スケジュール (学習コードと同一: betas = linspace(1e-4, 0.02, 1000) の cumprod) ----
const T = 1000;
const AB = new Float64Array(T);
{
  let c = 1;
  for (let i = 0; i < T; i++) {
    const beta = 1e-4 + (0.02 - 1e-4) * (i / (T - 1));
    c *= (1 - beta);
    AB[i] = c;
  }
}
function ddimTs(steps) {
  const ts = [];
  for (let i = 0; i < steps; i++) {
    const v = Math.trunc(999 - 999 * (steps === 1 ? 0 : i / (steps - 1)));
    if (ts.length === 0 || ts[ts.length - 1] !== v) ts.push(v);
  }
  return ts;
}

async function ensureOrt(ortBase) {
  if (!ortP) {
    ortP = (async () => {
      importScripts(ortBase + 'ort.min.js');
      ort.env.wasm.wasmPaths = ortBase;
      const hc = (self.navigator && self.navigator.hardwareConcurrency) || 2;
      ort.env.wasm.numThreads = Math.max(1, Math.min(4, hc));
    })();
  }
  return ortP;
}

async function getSession(phase, ortBase, resPx) {
  const key = phase + '@' + resPx;
  if (!sessions[key]) {
    sessions[key] = (async () => {
      await ensureOrt(ortBase);
      const is128 = resPx === 128;
      self.postMessage({ type: 'progress', stage: 'load', msg: is128 ? '画像モデル（128×128）を読み込んでいます（約53MB・初回のみ）…' : '画像モデルを読み込んでいます（約63MB・初回のみ）…' });
      const res = await fetch(HF_BASE + (is128 ? 'img128_' : 'img_') + phase + '.onnx');
      if (!res.ok) throw new Error('画像モデルのダウンロードに失敗しました (' + res.status + ')');
      const buf = await res.arrayBuffer();
      return ort.InferenceSession.create(buf, { executionProviders: ['wasm'] });
    })();
    sessions[key].catch(() => { delete sessions[key]; });
  }
  return sessions[key];
}

self.onmessage = async (e) => {
  const m = e.data;
  if (!m || m.type !== 'generate') return;
  try {
    const S = m.res === 128 ? 128 : 64;
    const sess = await getSession(m.phase, m.ortBase, S);
    const N = 3 * S * S;
    const randn = makeRandn(m.seed >>> 0);
    let x = new Float32Array(N);
    for (let i = 0; i < N; i++) x[i] = randn();
    const ts = ddimTs(m.steps);
    const t0 = Date.now();
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i];
      const out = await sess.run({
        x: new ort.Tensor('float32', x, [1, 3, S, S]),
        t: new ort.Tensor('int64', BigInt64Array.from([BigInt(t)]), [1]),
        y: new ort.Tensor('int64', BigInt64Array.from([BigInt(m.cls)]), [1]),
      });
      const eps = out.eps.data;
      const abT = AB[t];
      const sAbT = Math.sqrt(abT), s1m = Math.sqrt(1 - abT);
      const x0 = new Float32Array(N);
      for (let j = 0; j < N; j++) {
        let v = (x[j] - s1m * eps[j]) / sAbT;
        x0[j] = v < -1 ? -1 : v > 1 ? 1 : v;
      }
      if (i === ts.length - 1) {
        x = x0;
      } else {
        const abN = AB[ts[i + 1]];
        const sAbN = Math.sqrt(abN), s1mN = Math.sqrt(1 - abN);
        const nx = new Float32Array(N);
        for (let j = 0; j < N; j++) nx[j] = sAbN * x0[j] + s1mN * eps[j];
        x = nx;
      }
      self.postMessage({ type: 'progress', stage: 'step', cur: i + 1, total: ts.length });
    }
    const rgba = new Uint8Array(S * S * 4);
    for (let p = 0; p < S * S; p++) {
      for (let c = 0; c < 3; c++) {
        const v = Math.round((x[c * S * S + p] + 1) * 127.5);
        rgba[p * 4 + c] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
      rgba[p * 4 + 3] = 255;
    }
    self.postMessage({ type: 'done', rgba: rgba.buffer, ms: Date.now() - t0, size: S }, [rgba.buffer]);
  } catch (err) {
    self.postMessage({ type: 'error', message: String((err && err.message) || err) });
  }
};
