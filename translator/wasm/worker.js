// TDXTranslator WASM Worker — オンデマンド起動の compute worker。
// 用途: バッチ hash / 将来の IndexedDB offload など、main thread を空けたい処理。
//
// 通常の detector / cache 経路は translator/wasm/index.js (main thread WASM) を使う。
// Worker は spawnWorker() で明示的に起動し、postMessage RPC で操作する。
//
// プロトコル:
//   onmessage:  { id, op: 'detectScript' | 'fnv1a32' | 'isAllAscii', text }
//   postMessage: { id, ok: true, result }
//                { id, ok: false, error }
//   起動時 self → { type: 'ready' } / { type: 'fatal', error }

let mod = null;
let memU8 = null;

(async function init() {
  try {
    const url = self.location.href.replace(/worker\.js(\?.*)?$/, 'probe.wasm');
    let inst;
    try {
      const r = await WebAssembly.instantiateStreaming(fetch(url), {});
      inst = r.instance;
    } catch (_) {
      const resp = await fetch(url);
      const buf = await resp.arrayBuffer();
      const r = await WebAssembly.instantiate(buf, {});
      inst = r.instance;
    }
    mod = inst.exports;
    if (!mod || typeof mod.detectScript !== 'function') {
      throw new Error('probe.wasm exports missing in worker');
    }
    memU8 = new Uint8Array(mod.memory.buffer);
    self.postMessage({ type: 'ready' });
  } catch (e) {
    self.postMessage({ type: 'fatal', error: (e && e.message) || String(e) });
  }
})();

function writeString(text) {
  const enc = new TextEncoder().encode(text);
  const ptr = mod.alloc(enc.length);
  if (ptr === 0) return null;
  if (memU8.buffer !== mod.memory.buffer) {
    memU8 = new Uint8Array(mod.memory.buffer);
  }
  memU8.set(enc, ptr);
  return { ptr, len: enc.length };
}

self.onmessage = function (e) {
  const msg = e.data || {};
  const id = msg.id;
  if (!mod) {
    self.postMessage({ id, ok: false, error: 'wasm not ready' });
    return;
  }
  const text = typeof msg.text === 'string' ? msg.text : '';
  const buf = writeString(text);
  if (!buf) {
    self.postMessage({ id, ok: false, error: 'alloc failed' });
    return;
  }
  const t0 = performance.now();
  try {
    let result;
    switch (msg.op) {
      case 'detectScript': {
        const cls = mod.detectScript(buf.ptr, buf.len);
        const labels = ['latin', 'cjk', 'cyrillic', 'arabic', 'other'];
        result = cls < 0 ? null : { class: cls, label: labels[cls] || 'other' };
        break;
      }
      case 'fnv1a32':
        result = mod.fnv1a32(buf.ptr, buf.len) >>> 0;
        break;
      case 'isAllAscii':
        result = mod.isAllAscii(buf.ptr, buf.len) === 1;
        break;
      default:
        self.postMessage({ id, ok: false, error: `unknown op: ${msg.op}` });
        return;
    }
    const dur = performance.now() - t0;
    self.postMessage({ id, ok: true, result, durMs: dur });
  } catch (err) {
    self.postMessage({ id, ok: false, error: (err && err.message) || String(err) });
  } finally {
    mod.reset_alloc();
  }
};
