/* 字体修复 · 后台线程：Pyodide + fontTools + pyclipper，全部在本机运行，不上传 */
'use strict';
var PYODIDE = 'v0.28.3';
var MIRRORS = ['cdn', 'fastly', 'gcore', 'testingcf'].map(function (h) {
  return 'https://' + h + '.jsdelivr.net/pyodide/' + PYODIDE + '/full/';
});
// 自托管时可用 ?pyodide=/路径/ 指向同源目录（只接受本站路径）
var LOCAL = new URLSearchParams(self.location.search).get('pyodide');
if (LOCAL && /^\/[\w\/.-]*\/$/.test(LOCAL)) MIRRORS.unshift(self.location.origin + LOCAL);
var py = null, F = null, hasClipper = false;

function post(type, data) { data = data || {}; data.type = type; self.postMessage(data); }
self.ffProgress = function (stage, done, total) { post('progress', { stage: String(stage), done: done | 0, total: total | 0 }); };

async function boot() {
  var base = null, lastErr = null;
  for (var i = 0; i < MIRRORS.length && !base; i++) {
    try { importScripts(MIRRORS[i] + 'pyodide.js'); base = MIRRORS[i]; } catch (e) { lastErr = e; }
  }
  if (!base) throw new Error('运行环境下载失败，请检查网络后重试（' + (lastErr && lastErr.message) + '）');
  post('progress', { stage: '启动 Python' });
  py = await loadPyodide({ indexURL: base });
  post('progress', { stage: '下载 fontTools' });
  await py.loadPackage('fonttools');
  try { await py.loadPackage('pyclipper'); hasClipper = true; } catch (e) { hasClipper = false; }
  post('progress', { stage: '准备字表' });
  var files = ['fontfix.py', 'UniGB-UTF32-H.txt', 'UniCNS-UTF32-H.txt'];
  py.FS.mkdirTree('/ff');
  for (var k = 0; k < files.length; k++) {
    var r = await fetch(files[k] + '?v=1');
    if (!r.ok) throw new Error('缺少 ' + files[k]);
    py.FS.writeFile('/ff/' + files[k], new Uint8Array(await r.arrayBuffer()));
  }
  py.runPython([
    'import sys; sys.path.insert(0, "/ff")',
    'import fontfix as F, js',
    'F.load_cmap("/ff/UniGB-UTF32-H.txt", "GB1"); F.load_cmap("/ff/UniCNS-UTF32-H.txt", "CNS1")',
    'F.set_progress(lambda s, d, t: js.ffProgress(s, d, t))'
  ].join('\n'));
  F = py.globals.get('F');
  post('ready', { pyclipper: hasClipper && !!F.pyclipper });
}

function toJs(x) { var v = x.toJs({ dict_converter: Object.fromEntries }); if (x.destroy) x.destroy(); return v; }

self.onmessage = async function (ev) {
  var m = ev.data;
  try {
    if (m.type === 'init') { await boot(); return; }
    if (m.type === 'load') {
      try { py.FS.unlink('/ff/in.bin'); } catch (e) {}
      py.FS.writeFile('/ff/in.bin', new Uint8Array(m.buffer));
      m.buffer = null;
      post('inspected', { info: toJs(F.inspect('/ff/in.bin')) });
      return;
    }
    if (m.type === 'preview') {
      var r = F.preview('/ff/in.bin', m.face, m.text, m.scale, m.weight, m.scope);
      post('preview', { seq: m.seq, data: toJs(r) });
      return;
    }
    if (m.type === 'run') {
      var o = {}; for (var k in m.opts) if (m.opts[k] != null) o[k] = m.opts[k];
      var opts = py.toPy(o);
      var res = toJs(F.process('/ff/in.bin', '/ff/out.bin', opts));
      opts.destroy();
      var out = py.FS.readFile('/ff/out.bin');
      py.FS.unlink('/ff/out.bin');
      var buf = out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
      out = null;
      self.postMessage({ type: 'done', result: res, buffer: buf }, [buf]);
      return;
    }
  } catch (e) {
    var msg = String(e && e.message || e);
    if (/MemoryError|out of memory|Out of memory|memory access out of bounds|Cannot enlarge memory/i.test(msg)) msg = 'MEMORY:' + msg;
    post('error', { op: m.type, message: msg.slice(-1500) });
  }
};
