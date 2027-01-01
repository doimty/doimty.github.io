/* 字体修复 · 后台线程：Pyodide + fontTools + pyclipper，全部在本机运行，不上传 */
'use strict';
// 两套运行环境：新浏览器用 0.28.3；iOS / Safari 16.4 以下（如 iOS 15）用 0.24.1（官方支持 Safari 14+）
// 都默认从本站加载，jsDelivr 与镜像作备用
var CDN = ['cdn', 'fastly', 'gcore', 'testingcf'];
function rt(ver, dir, pkgs) {
  var bases = [new URL(dir, self.location.href).href].concat(CDN.map(function (h) { return 'https://' + h + '.jsdelivr.net/pyodide/v' + ver + '/full/'; }));
  return { ver: ver, bases: bases, pkgs: pkgs };
}
var MODERN = rt('0.28.3', 'pyodide/', ['fonttools', 'numpy']);
var LEGACY = rt('0.24.1', 'pyodide-legacy/', ['fonttools']);
function oldWebKit() {
  var ua = self.navigator.userAgent, m = ua.match(/OS (\d+)_(\d+)[_ ].*like Mac OS X/);
  if (m) return +m[1] < 16 || (+m[1] === 16 && +m[2] < 4);
  m = ua.match(/Version\/(\d+)\.(\d+).*Safari/);
  if (m && !/Chrome|Chromium|Edg\//.test(ua)) return +m[1] < 16 || (+m[1] === 16 && +m[2] < 4);
  return false;
}
var Q = new URLSearchParams(self.location.search);
var RUNTIMES = (Q.get('rt') === 'legacy' || (Q.get('rt') !== 'modern' && oldWebKit())) ? [LEGACY, MODERN] : [MODERN, LEGACY];
// 自托管调试：?pyodide=/路径/ 指向同源目录（只接受本站路径）
var LOCAL = Q.get('pyodide');
if (LOCAL && /^\/[\w\/.-]*\/$/.test(LOCAL)) RUNTIMES[0].bases.unshift(self.location.origin + LOCAL);
var py = null, F = null, hasClipper = false;

function post(type, data) { data = data || {}; data.type = type; self.postMessage(data); }
self.ffProgress = function (stage, done, total) { post('progress', { stage: String(stage), done: done | 0, total: total | 0 }); };

self.ffCheckpoint = function (group, batch, data) {
  var u = data.toJs ? data.toJs() : data; if (data.destroy) data.destroy();
  var buf = u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength);
  self.postMessage({ type: 'ckpt', group: group, batch: batch, data: buf }, [buf]);
};

async function tryBase(base, r) {
  self.loadPyodide = undefined;
  importScripts(base + 'pyodide.js');
  var p = await loadPyodide({ indexURL: base });
  post('progress', { stage: '下载 fontTools' });
  await p.loadPackage(r.pkgs);
  return p;
}
async function boot() {
  var errs = [];
  for (var k = 0; k < RUNTIMES.length && !py; k++) {
    var r = RUNTIMES[k];
    for (var i = 0; i < r.bases.length && !py; i++) {
      try { py = await tryBase(r.bases[i], r); self.ffBase = r.bases[i]; self.ffVer = r.ver; }
      catch (e) {
        py = null; var msg = String(e && e.message || e);
        if (msg !== 'Script error.') errs.push(r.ver + '：' + msg.slice(0, 160));
      }
    }
  }
  if (!py) throw new Error('运行环境加载失败（' + (errs[0] || '网络错误') + '）');
  try { await py.loadPackage('pyclipper'); hasClipper = true; } catch (e) { hasClipper = false; }
  post('progress', { stage: '准备字表' });
  var files = ['fontfix.py', 'UniGB-UTF32-H.txt', 'UniCNS-UTF32-H.txt'];
  py.FS.mkdirTree('/ff');
  for (var k = 0; k < files.length; k++) {
    var r = await fetch(files[k] + '?v=5');
    if (!r.ok) throw new Error('缺少 ' + files[k]);
    py.FS.writeFile('/ff/' + files[k], new Uint8Array(await r.arrayBuffer()));
  }
  py.runPython([
    'import sys; sys.path.insert(0, "/ff")',
    'import fontfix as F, js',
    'F.load_cmap("/ff/UniGB-UTF32-H.txt", "GB1"); F.load_cmap("/ff/UniCNS-UTF32-H.txt", "CNS1")',
    'F.set_progress(lambda s, d, t: js.ffProgress(s, d, t))',
    'from pyodide.ffi import to_js',
    'F.set_checkpoint(lambda g, b, blob: js.ffCheckpoint(g, b, to_js(blob)))'
  ].join('\n'));
  F = py.globals.get('F');
  post('ready', { pyclipper: hasClipper && !!F.pyclipper, version: self.ffVer });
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
      py.runPython('F._pv.clear(); F._pc.clear()');
      post('inspected', { info: toJs(F.inspect('/ff/in.bin')) });
      return;
    }
    if (m.type === 'latin') {
      try { py.FS.unlink('/ff/latin.bin'); } catch (e) {}
      py.FS.writeFile('/ff/latin.bin', new Uint8Array(m.buffer)); m.buffer = null;
      py.runPython('F._latin.clear(); F._lsrc.clear(); F._pc.clear()');
      post('latininfo', { info: toJs(F.inspect_latin('/ff/latin.bin')) });
      return;
    }
    if (m.type === 'donor') {
      try { py.FS.unlink('/ff/donor.bin'); } catch (e) {}
      py.FS.writeFile('/ff/donor.bin', new Uint8Array(m.buffer)); m.buffer = null;
      py.runPython('F._donor.clear(); F._pc.clear()');
      post('donorinfo', { info: toJs(F.inspect_donor('/ff/donor.bin')) });
      return;
    }
    if (m.type === 'preview') {
      var r = F.preview('/ff/in.bin', m.face, m.text, m.scale, m.weight, m.scope, m.latin || null, m.lsize || 1, m.ldy || 0, m.bref == null ? null : m.bref, m.carve || '', m.port || null, m.pscope || 'all');
      post('preview', { seq: m.seq, data: toJs(r) });
      return;
    }
    if (m.type === 'run') {
      var o = {}; for (var k in m.opts) if (m.opts[k] != null) o[k] = m.opts[k];
      try { py.FS.readdir('/ff/ckpt').forEach(function (n) { if (n[0] !== '.') py.FS.unlink('/ff/ckpt/' + n); }); } catch (e) { py.FS.mkdirTree('/ff/ckpt'); }
      if (m.resume && m.resume.length) {
        m.resume.forEach(function (r) { py.FS.writeFile('/ff/ckpt/' + r.name, new Uint8Array(r.data)); });
        o.resume_dir = '/ff/ckpt';
      }
      m.resume = null;
      var opts = py.toPy(o);
      var res;
      try { res = toJs(F.process('/ff/in.bin', '/ff/out.bin', opts)); }
      finally { opts.destroy(); }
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
