/* 字体修复 · 页面逻辑（不上传：文件只交给本页的后台线程） */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var W = null, ready = false, file = null, info = null, busy = false, pending = false;
  var seq = 0, pvTimer = 0, t0 = 0, tick = 0, outURL = null, hasClipper = true;
  var MOBILE = /iPhone|iPad|iPod|Android|Mobile/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));

  var doneGroups = {}, chaining = false, curKey = '', outBlob = null;
  var gen = 0, runCtx = null;  // gen：每次重启后台线程或换文件加一，过期的异步回调据此丢弃
  var CKV = 'v2|';
  var BLUR_MIN = [8, 12];  // 修糊字每个字重在电脑上的大致分钟数  // 续跑存档格式/算法版本，改了算法就加一

  /* ── 续跑存档（IndexedDB）：调粗细每 400 个字形存一批 ── */
  var DB = null;
  function idb() {
    if (DB) return DB;
    DB = new Promise(function (res) {
      try {
        var r = indexedDB.open('fontfix', 1);
        r.onupgradeneeded = function () { r.result.createObjectStore('ck'); };
        r.onsuccess = function () { res(r.result); };
        r.onerror = function () { res(null); };
        r.onblocked = function () { res(null); };
      } catch (e) { res(null); }
    });
    return DB;
  }
  function range(p) { return IDBKeyRange.bound(p, p + '\uffff'); }
  function ckPut(k, v) {
    return idb().then(function (db) {
      if (!db) return;
      return new Promise(function (res) { var t = db.transaction('ck', 'readwrite'); t.objectStore('ck').put(v, k); t.oncomplete = res; t.onerror = res; t.onabort = res; });
    });
  }
  function ckList(p) {
    return idb().then(function (db) {
      if (!db) return [];
      return new Promise(function (res) {
        var out = [], rq = db.transaction('ck').objectStore('ck').openCursor(range(p));
        rq.onsuccess = function () { var c = rq.result; if (c) { out.push({ key: c.key, data: c.value }); c.continue(); } else res(out); };
        rq.onerror = function () { res(out); };
      });
    });
  }
  function ckDel(p) {
    return idb().then(function (db) {
      if (!db) return;
      return new Promise(function (res) { var t = db.transaction('ck', 'readwrite'); t.objectStore('ck').delete(range(p)); t.oncomplete = res; t.onerror = res; });
    });
  }
  function fileKey() { return file ? CKV + file.name + '|' + file.size + '|' + file.lastModified + '|' : ''; }
  function paramKey(o) {
    return fileKey() + 'w' + o.weight + '|' + o.scope + '|' + (o.port_src && portFile ? 'P' + portFile.name + '-' + portFile.size + '-' + portFile.lastModified + '-' + (o.port_groups || []).join(',') + '-' + o.port_scope + '|' : '') + (o.fixbold ? 'B' + (o.fixbold_groups || []).join(',') + '-' + o.fixbold_carve + '|' : '') + (o.latin_src && latinFile ? 'L' + latinFile.name + '-' + latinFile.size + '-' + latinFile.lastModified + '-' + o.latin_size + '-' + o.latin_dy + '|' : '');
  }

  if (/Sileo|Zebra|Cydia|Installer/i.test(navigator.userAgent)) document.documentElement.classList.add('in-pm');
  if (MOBILE) $('mobile-note').hidden = false;

  function env(text, cls) { $('env-t').textContent = text; $('env').className = 'env' + (cls ? ' ' + cls : ''); }
  function mb(n) { return (n / 1048576).toFixed(n > 10485760 ? 1 : 2) + ' MB'; }
  function fmt(n) { return Number(n).toLocaleString('zh-CN'); }
  function el(tag, attrs, text) {
    var e = document.createElement(tag);
    if (attrs) for (var k in attrs) e.setAttribute(k, attrs[k]);
    if (text != null) e.textContent = text;
    return e;
  }

  /* ── 后台线程 ── */
  function start() {
    ready = false; gen++;
    if (!window.Worker || typeof WebAssembly !== 'object') { env('这个浏览器不支持 WebAssembly，换新版 Chrome、Edge 或 Safari', 'bad'); return; }
    var q = new URLSearchParams(location.search), lp = q.get('pyodide'), rtq = q.get('rt');
    W = new Worker('worker.js?v=8' + (lp ? '&pyodide=' + encodeURIComponent(lp) : '') + (rtq ? '&rt=' + encodeURIComponent(rtq) : ''));
    W.onmessage = onMsg;
    W.onerror = function (e) { fail('运行环境出错：' + (e.message || '未知错误')); };
    env('正在下载运行环境（约 13 MB，第一次较慢）…');
    W.postMessage({ type: 'init' });
  }
  function onMsg(ev) {
    var m = ev.data;
    if (m.type === 'progress') {
      if (!ready) { env(m.stage + '…'); return; }
      progress(m.stage, m.done, m.total); return;
    }
    if (m.type === 'ready') {
      ready = true; hasClipper = m.pyclipper;
      $('no-clipper').hidden = hasClipper;
      $('o-weight').disabled = !hasClipper;
      env('运行环境就绪' + (m.version === '0.24.1' ? '（旧版 Safari 兼容模式）' : '') + '，字体只在本机处理', 'ok');
      if (latinFile) sendLatin();
      if (portFile) sendPort();
      if (file) load(file);
      return;
    }
    if (m.type === 'latininfo') { latinInfo = m.info; showLatin(); return; }
    if (m.type === 'donorinfo') { portInfo = m.info; showPort(); return; }
    if (m.type === 'inspected') { busy = false; info = m.info; showInfo(); return; }
    if (m.type === 'preview') { if (m.seq === seq) drawPreview(m.data); return; }
    if (m.type === 'done') { if (runCtx) finish(m.result, m.buffer); return; }
    if (m.type === 'ckpt') { if (curKey && runCtx) ckPut(curKey + 'g' + m.group + '_b' + m.batch, m.data); return; }
    if (m.type === 'error') {
      if (m.op === 'preview') return;
      fail(m.message);
    }
  }

  /* ── 选择文件 ── */
  function pick(f) {
    if (!f || runCtx) return;  // 处理中不换文件（先取消）
    if (!/\.(ttc|ttf|otf)$/i.test(f.name)) { fail('要 .ttc、.ttf 或 .otf'); return; }
    file = f; info = null; resetDone(); gen++;
    if (!chaining) { doneGroups = {}; outBlob = null; }
    chaining = false;
    $('drop-t').textContent = f.name;
    $('drop-s').textContent = mb(f.size) + ' · 点这里换一个';
    $('go').disabled = true; $('go-s').textContent = '正在读取字体';
    if (ready) load(f); else env('运行环境还在下载，下载完自动读取…');
  }
  function load(f) {
    busy = true; env('正在读取 ' + f.name + '…');
    var g = gen, w = W;
    f.arrayBuffer().then(function (buf) {
      if (g !== gen || w !== W || file !== f) return;  // 期间换了文件或重启了线程
      w.postMessage({ type: 'load', buffer: buf }, [buf]);
    }).catch(function (e) { if (g === gen && file === f) fail('读取文件失败：' + (e && e.message || e)); });
  }
  /* ── 移植字形 ── */
  var portFile = null, portInfo = null;
  function sendPort() {
    var pf = portFile, w = W;
    pf.arrayBuffer().then(function (buf) {
      if (pf !== portFile || w !== W) return;
      w.postMessage({ type: 'donor', buffer: buf }, [buf]);
    }).catch(function (e) {
      if (pf !== portFile) return;
      $('port-s').textContent = '读取失败：' + (e && e.message || e) + '，换一个试试';
    });
  }
  function pickPort(f) {
    if (!f || runCtx) return;
    if (!/\.(ttc|ttf|otf)$/i.test(f.name)) { $('port-s').textContent = '要 .ttc、.ttf 或 .otf'; return; }
    portFile = f; portInfo = null; $('o-port').disabled = true;
    $('port-t').textContent = f.name; $('port-s').textContent = '正在读取…';
    if (ready) sendPort();
  }
  function portWeights() { var ws = {}; (portInfo ? portInfo.faces : []).forEach(function (x) { if (x.chars && x.glyf !== undefined) ws[x.weight] = 1; }); return ws; }
  function showPort() {
    var ws = portWeights(), n = Object.keys(ws).length;
    $('port-t').textContent = portFile.name + ' · 点这里换一个';
    if (!n) { $('port-s').textContent = '这个字体里没有可用的字'; $('o-port').disabled = true; summary(); return; }
    $('port-s').textContent = portInfo.faces.length + ' 个字面、' + n + ' 种字重';
    portGroups(); summary(); preview();
  }
  function portGroups() {
    var wrap = $('pgroups'); wrap.innerHTML = '';
    if (!info || !portInfo) { $('o-port').disabled = true; portOpts(); return; }
    var ws = portWeights(), gs = groups(), any = 0;
    gs.forEach(function (g, i) {
      var r = g.filter(function (f) { return f.ordering === 'GB1' && f.name.charAt(0) !== '.'; })[0] || g[0];
      var w = r.want || r.weight || 400;
      if (!ws[w] || r.outlines !== 'glyf') return;
      any++;
      var b = el('button', { type: 'button', 'class': 'on', 'data-g': i, 'aria-pressed': 'true' }, gs.length > 1 ? shortName(r) : (r.name || '全部'));
      b.onclick = function () { var on = !b.classList.contains('on'); b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); summary(); preview(); };
      wrap.appendChild(b);
    });
    $('o-port').disabled = !any;
    if (!any) { $('o-port').checked = false; $('port-s').textContent = '两个字体没有相同的字重，不能配对'; }
    else if (!$('o-port').dataset.touched) $('o-port').checked = true;
    portOpts();
  }
  function portOn() { return !!portInfo && !$('o-port').disabled && $('o-port').checked; }
  function portSel() { return [].map.call(document.querySelectorAll('#pgroups button.on'), function (b) { return +b.dataset.g; }); }
  function portOpts() { $('port-opts').hidden = !portOn(); }
  $('port-file').addEventListener('change', function () { pickPort(this.files[0]); this.value = ''; });
  $('o-port').addEventListener('change', function () { this.dataset.touched = '1'; portOpts(); summary(); preview(); });
  [].forEach.call($('pscope').children, function (b) {
    b.onclick = function () {
      [].forEach.call($('pscope').children, function (x) { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', x === b); });
      summary(); preview();
    };
  });

  /* ── 英数替换 ── */
  var latinFile = null, latinInfo = null;
  function sendLatin() {
    var lf = latinFile, w = W;
    lf.arrayBuffer().then(function (buf) {
      if (lf !== latinFile || w !== W) return;
      w.postMessage({ type: 'latin', buffer: buf }, [buf]);
    }).catch(function (e) {
      if (lf !== latinFile) return;
      $('latin-s').textContent = '读取失败：' + (e && e.message || e) + '，换一个试试';
    });
  }
  function pickLatin(f) {
    if (!f) return;
    if (!/\.(ttc|ttf|otf)$/i.test(f.name)) { $('latin-s').textContent = '要 .ttc、.ttf 或 .otf'; return; }
    latinFile = f; latinInfo = null;
    $('latin-t').textContent = f.name; $('latin-s').textContent = '正在读取…';
    if (ready) sendLatin();
  }
  function showLatin() {
    var fs = latinInfo.faces.filter(function (x) { return x.cover > 0; });
    var cov = fs.reduce(function (a, x) { return Math.max(a, x.cover); }, 0);
    var ok = fs.length > 0;
    $('o-latin').disabled = !ok;
    if (ok && !$('o-latin').dataset.touched) $('o-latin').checked = true;
    var ws = {}; fs.forEach(function (x) { ws[x.weight] = 1; });
    $('latin-s').textContent = ok ? (fs.length > 1 ? fs.length + ' 个字面、' + Object.keys(ws).length + ' 种字重' : (fs[0].name || latinFile.name)) + ' · 有 ' + cov + ' 个可替换的字' : '这个字体里没有英数，换一个';
    $('latin-t').textContent = latinFile.name + ' · 点这里换一个';
    latinOpts(); summary(); preview();
  }
  function latinOn() { return !!latinInfo && !$('o-latin').disabled && $('o-latin').checked; }
  function latinOpts() {
    $('latin-opts').hidden = !latinOn();
    var v = +$('o-lsize').value, d = +$('o-ldy').value;
    $('v-lsize').textContent = v + '%';
    $('v-ldy').textContent = d === 0 ? '不动' : (d > 0 ? '上移 ' : '下移 ') + Math.abs(d) + '‰ 字号';
    fill($('o-lsize')); fill($('o-ldy'));
  }
  $('latin-file').addEventListener('change', function () { pickLatin(this.files[0]); this.value = ''; });
  $('o-latin').addEventListener('change', function () { this.dataset.touched = '1'; latinOpts(); summary(); preview(); });
  ['o-lsize', 'o-ldy'].forEach(function (id) { $(id).addEventListener('input', function () { latinOpts(); summary(); preview(); }); });

  // iOS 的文件选择器按 accept 过滤，.ttc 没有登记的类型会被灰掉，所以只在电脑上加 accept
  if (!/iPhone|iPad|iPod/i.test(navigator.userAgent) && !(navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent)))
    { $('file').setAttribute('accept', '.ttc,.ttf,.otf'); $('latin-file').setAttribute('accept', '.ttc,.ttf,.otf'); $('port-file').setAttribute('accept', '.ttc,.ttf,.otf'); }
  $('file').addEventListener('change', function () { pick(this.files[0]); this.value = ''; });
  var drop = $('drop');
  ['dragenter', 'dragover'].forEach(function (t) { drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.add('over'); }); });
  ['dragleave', 'drop'].forEach(function (t) { drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.remove('over'); }); });
  drop.addEventListener('drop', function (e) { pick(e.dataTransfer.files[0]); });

  /* ── 检查结果 ── */
  function groups() {
    var g = [];
    info.faces.forEach(function (f) { (g[f.group] = g[f.group] || []).push(f); });
    return g;
  }
  function shortName(f) {
    var s = f.name.replace(/^\./, '').replace(/PingFang|\b(SC|TC|HK|MO)\b/g, '').trim();
    return s || f.name;
  }
  function showInfo() {
    var faces = info.faces, gs = groups();
    var cjk = faces.some(function (f) { return f.cjk; });
    var cjkG = gs.filter(function (g) { return g[0].cjk; });
    var sortedN = cjkG.filter(function (g) { return g[0].gidcid >= g[0].gidcid_total * 0.99; }).length;
    var sorted = cjk && sortedN === cjkG.length;
    var withOrd = faces.filter(function (f) { return f.ordering; });
    var cidgN = withOrd.filter(function (f) { return f.cidg; }).length;
    var badW = faces.filter(function (f) { return f.want && f.weight !== f.want; });
    var dl = $('summary'); dl.innerHTML = ''; dl.hidden = false;
    function row(k, v, cls) {
      dl.appendChild(el('dt', null, k));
      var dd = el('dd'); var b = el('b', cls ? { 'class': cls } : null, v); dd.appendChild(b); dl.appendChild(dd);
    }
    row('字面', faces.length + ' 个' + (info.ttc ? '，' + info.groups + ' 套字形' : ''));
    if (cjk) {
      var g0 = gs.map(function (g) { return g[0]; }).filter(function (f) { return f.cjk; })[0];
      row('字形号', sorted ? '已按 GB1 排好（' + fmt(g0.gidcid) + ' 字）' : sortedN ? sortedN + '/' + cjkG.length + ' 套已排好，其余还没排' : '没按 GB1 排，微信 PDF 会乱码', sorted ? 'ok' : 'bad');
    } else row('字形号', '英文字体，不需要重排');
    if (withOrd.length) row('cidg 表', cidgN === withOrd.length ? '有' : cidgN ? cidgN + '/' + withOrd.length + ' 个字面有' : '没有', cidgN === withOrd.length ? 'ok' : 'bad');
    var wd = faces.filter(function (f) { return f.want; }).length;
    if (wd) row('字重标记', badW.length ? badW.length + ' 个字面不对' + (badW.every(function (f) { return f.weight === 400; }) ? '（都写着 400）' : '') : '正确', badW.length ? 'bad' : 'ok');
    var outl = faces[0].outlines;
    if (outl !== 'glyf') row('轮廓', outl + '，只能缩放和补标记', 'bad');

    // 预设
    $('o-reorder').disabled = !cjk; $('o-cidg').disabled = !withOrd.length; $('o-wmark').disabled = !wd;
    $('o-reorder').checked = cjk && !sorted;
    $('o-cidg').checked = !!withOrd.length && (cidgN < withOrd.length || (cjk && !sorted));
    $('o-wmark').checked = badW.length > 0;
    var weightable = hasClipper && outl === 'glyf';
    $('o-weight').disabled = !weightable;

    // 字重组
    var wrap = $('wgroups'); wrap.innerHTML = '';
    if (gs.length > 1) {
      gs.forEach(function (g, i) {
        var rep = g.filter(function (f) { return f.ordering === 'GB1' && f.name.charAt(0) !== '.'; })[0] || g[0];
        var b = el('button', { type: 'button', 'class': 'on', 'data-g': i, 'aria-pressed': 'true' }, shortName(rep));
        b.onclick = function () { var on = !b.classList.contains('on'); b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); summary(); };
        wrap.appendChild(b);
      });
    }
    $('wgroups-wrap').hidden = gs.length < 2;

    // 修加粗糊字：有比它细的字重可以参照的粗字重（≥600）
    var gwt = gs.map(function (g) { var r = g.filter(function (f) { return f.ordering === 'GB1' && f.name.charAt(0) !== '.'; })[0] || g[0]; return { w: r.want || r.weight || 400, rep: r }; });
    blurRefs = {};
    var bw = $('bgroups'); bw.innerHTML = '';
    gwt.forEach(function (x, i) {
      if (x.w < 600 || !gs[i][0].cjk) return;
      var lower = gwt.map(function (y, j) { return { w: y.w, j: j }; }).filter(function (y) { return y.w < x.w; });
      if (!lower.length) return;
      lower.sort(function (a, b) { return ((b.w === 500) - (a.w === 500)) || b.w - a.w; });
      blurRefs[i] = lower[0].j;
      var b = el('button', { type: 'button', 'data-g': i, 'aria-pressed': String(x.w === 600) }, shortName(x.rep) + ' ← ' + shortName(gwt[lower[0].j].rep));
      if (x.w === 600) b.classList.add('on');
      b.onclick = function () { var on = !b.classList.contains('on'); b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); summary(); preview(); };
      bw.appendChild(b);
    });
    var canBlur = hasClipper && outl === 'glyf' && bw.children.length > 0;
    $('o-blur').disabled = !canBlur; if (!canBlur) $('o-blur').checked = false;
    $('blur-s').textContent = canBlur ? '拿细一档（通常 Medium）当参照，只改糊掉的字' : (outl !== 'glyf' ? '这个字体不是 TrueType 轮廓，不能修' : !hasClipper ? '没加载到轮廓运算组件' : '要同一个包里有 Medium 和更粗的字重');
    blurOpts();
    portGroups();

    // 一次只处理一个字重
    var ow = $('one-groups'); ow.innerHTML = '';
    $('one-wrap').hidden = gs.length < 2;
    if (gs.length > 1) {
      if (!$('one-wrap').dataset.touched) $('o-one').checked = MOBILE;
      var pickG = -1;
      gs.forEach(function (g, i) { if (pickG < 0 && !doneGroups[i]) pickG = i; });
      if (pickG < 0) pickG = 0;
      gs.forEach(function (g, i) {
        var rep2 = g.filter(function (f) { return f.ordering === 'GB1' && f.name.charAt(0) !== '.'; })[0] || g[0];
        var b = el('button', { type: 'button', 'data-g': i, role: 'radio', 'aria-checked': String(i === pickG) }, shortName(rep2) + (doneGroups[i] ? ' ✓' : ''));
        if (i === pickG) b.classList.add('on');
        b.onclick = function () {
          [].forEach.call(ow.children, function (x) { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', x === b); });
          followGroup(); summary(); preview();
        };
        ow.appendChild(b);
      });
    }
    oneMode();

    // 预览字面
    var sel = $('pv-face'); sel.innerHTML = '';
    var best = 0, bestScore = -1;
    faces.forEach(function (f) {
      if (f.name.charAt(0) === '.' && faces.length > 1) return;
      sel.appendChild(el('option', { value: f.index }, f.name));
      var sc = (f.ordering === 'GB1' ? 2 : 0) + (f.want === 400 || /Regular/i.test(f.name) ? 1 : 0);
      if (sc > bestScore) { bestScore = sc; best = f.index; }
    });
    sel.value = best;
    followGroup();
    if (!cjk) $('pv-text').value = 'Hamburg 2026 ¥€£ @#&';
    env('已读取 ' + file.name, 'ok');
    sizeLabel(); weightLabel(); summary(); preview();
  }

  function oneSel() { var b = document.querySelector('#one-groups button.on'); return b ? +b.dataset.g : 0; }
  function isOne() { return info && info.groups > 1 && $('o-one').checked; }
  function oneMode() {
    var on = isOne();
    $('one-groups').hidden = !on;
    $('wgroups-wrap').hidden = on || !info || info.groups < 2;
  }
  function followGroup() {
    // 单字重模式：预览跟着切到这个字重的 SC 字面
    if (!isOne()) return;
    var g = oneSel(), sel = $('pv-face');
    var f = info.faces.filter(function (x) { return x.group === g && x.name.charAt(0) !== '.'; });
    var best = f.filter(function (x) { return x.ordering === 'GB1'; })[0] || f[0];
    if (best) sel.value = best.index;
  }
  var blurRefs = {};
  function blurOn() { return !$('o-blur').disabled && $('o-blur').checked; }
  function blurSel() { return [].map.call(document.querySelectorAll('#bgroups button.on'), function (b) { return +b.dataset.g; }); }
  function blurOpts() { $('blur-opts').hidden = !blurOn(); }
  $('o-blur').addEventListener('change', function () { blurOpts(); summary(); preview(); });
  $('o-carve').addEventListener('input', function () { summary(); preview(); });
  $('o-one').addEventListener('change', function () { $('one-wrap').dataset.touched = '1'; oneMode(); followGroup(); summary(); preview(); });

  /* ── 选项 ── */
  function fill(r) {
    var p = (r.value - r.min) / (r.max - r.min) * 100;
    if (r.id === 'o-weight' || r.id === 'o-ldy') {
      r.classList.add('mid'); r.style.setProperty('--a', Math.min(p, 50) + '%'); r.style.setProperty('--b', Math.max(p, 50) + '%');
    } else r.style.setProperty('--p', p + '%');
  }
  function lineCenter() {
    var f = info && info.faces[0];
    return f ? (f.ascent + f.descent) / 2 : 360;
  }
  function sizeLabel() {
    var v = +$('o-scale').value, s = v / 100;
    $('v-scale').textContent = v + '%';
    var up = info ? Math.round(lineCenter() * (1 - s)) : Math.round(360 * (1 - s));
    var upem = info ? info.faces[0].upem : 1000;
    $('v-scale-s').textContent = v === 100 ? '原大小' : '整体上移 ' + up + ' 单位（字高 ' + upem + '）';
    [].forEach.call($('scale-chips').children, function (b) { b.classList.toggle('on', +b.dataset.v === v); });
    fill($('o-scale'));
  }
  function weightLabel() {
    var v = +$('o-weight').value;
    $('v-weight').textContent = v === 0 ? '原样' : (v < 0 ? '变细 ' : '加粗 ') + Math.abs(v);
    $('v-weight-s').textContent = v === 0 ? '拖动滑块调整' : '每边' + (v < 0 ? '内收 ' : '外扩 ') + (Math.abs(v) / 10).toFixed(2).replace(/0$/, '') + '% 字号';
    fill($('o-weight'));
  }
  function opts() {
    var gsel = [].map.call(document.querySelectorAll('#wgroups button.on'), function (b) { return +b.dataset.g; });
    var w = $('o-weight').disabled ? 0 : +$('o-weight').value;
    var multi = info && info.groups > 1;
    if (multi && !gsel.length) w = 0;
    return {
      reorder: !$('o-reorder').disabled && $('o-reorder').checked,
      cidg: !$('o-cidg').disabled && $('o-cidg').checked,
      weightmark: !$('o-wmark').disabled && $('o-wmark').checked,
      scale: +$('o-scale').value / 100,
      weight: w,
      scope: document.querySelector('#scope .on').dataset.v,
      weight_groups: isOne() ? null : (multi && info && gsel.length < info.groups ? gsel : null),
      only_groups: isOne() ? [oneSel()] : null,
      latin_src: latinOn() ? '/ff/latin.bin' : null,
      latin_size: +$('o-lsize').value / 100,
      latin_dy: +$('o-ldy').value,
      port_src: portOn() && portSel().length ? '/ff/donor.bin' : null,
      port_groups: portOn() ? portSel() : null,
      port_scope: document.querySelector('#pscope .on').dataset.v,
      fixbold: blurOn() && blurSel().length > 0,
      fixbold_groups: blurOn() ? blurSel() : null,
      fixbold_carve: $('o-carve').value.replace(/\s/g, '')
    };
  }
  function summary() {
    if (!info) return;
    var o = opts(), t = [];
    if (o.port_src) t.push('移植字形');
    if (o.fixbold) t.push('修加粗糊字');
    if (o.latin_src) t.push('换英数');
    if (o.reorder) t.push('重排字形号');
    if (o.cidg) t.push('补 cidg');
    if (o.weightmark) t.push('补字重标记');
    if (o.scale < 1) t.push('缩到 ' + Math.round(o.scale * 100) + '%');
    var one = !!o.only_groups;
    if (one) {
      var ob = document.querySelector('#one-groups button.on');
      t.unshift('只处理 ' + (ob ? ob.textContent.replace(' ✓', '') : ''));
    }
    if (o.weight) {
      var n = one ? 1 : o.weight_groups ? o.weight_groups.length : info.groups;
      t.push((o.weight < 0 ? '变细 ' : '加粗 ') + Math.abs(o.weight) + (info.groups > 1 ? '（' + n + ' 个字重）' : ''));
    }
    var real = t.length - (one ? 1 : 0);
    $('go').disabled = busy || !real;
    $('go-s').textContent = real ? t.join(' · ') : '还没选要改什么';
    var gn = one ? 1 : o.weight_groups ? o.weight_groups.length : info.groups;
    var mins = o.weight ? (o.scope === 'latin' ? '1–2 分钟' : '约 ' + 8 * gn + '–' + 12 * gn + ' 分钟') : '';
    var bn = o.fixbold ? (one ? (o.fixbold_groups.indexOf(o.only_groups[0]) >= 0 ? 1 : 0) : o.fixbold_groups.length) : 0;
    $('blur-hint').textContent = '这里的字不整字换，只挖开堵死的那块。想看效果，把字输进预览。' + (bn ? '这次预计 ' + BLUR_MIN[0] * bn + '–' + BLUR_MIN[1] * bn + ' 分钟。' : '');
    checkResume(o);
    $('weight-hint').textContent = '轮廓整体内缩或外扩。变细时细横杠和孔洞不会被吃掉，加粗时快粘上的地方少扩一点。' + (mins ? '这次调粗细预计' + mins + '。' : '');
  }
  var rsTimer = 0;
  function checkResume(o) {
    clearTimeout(rsTimer);
    rsTimer = setTimeout(function () {
      if (!(o.weight || o.fixbold) || !file || busy) { $('resume-note').hidden = true; return; }
      ckList(paramKey(o)).then(function (list) {
        var gs = {}; list.forEach(function (r) { gs[r.key.slice(paramKey(o).length).split('_')[0]] = 1; });
        $('resume-note').hidden = !list.length;
        if (list.length) $('resume-t').textContent = '上次做到一半，已保存约 ' + fmt(list.length * 400) + ' 个字形（' + Object.keys(gs).length + ' 个字重），开始处理会接着算。';
      });
    }, 200);
  }
  $('resume-clear').addEventListener('click', function () { ckDel(fileKey()).then(function () { $('resume-note').hidden = true; }); });
  ['o-reorder', 'o-cidg', 'o-wmark'].forEach(function (id) { $(id).addEventListener('change', summary); });
  $('o-scale').addEventListener('input', function () { sizeLabel(); summary(); preview(); });
  $('o-weight').addEventListener('input', function () { weightLabel(); summary(); preview(); });
  [].forEach.call($('scale-chips').children, function (b) {
    b.onclick = function () { $('o-scale').value = b.dataset.v; sizeLabel(); summary(); preview(); };
  });
  [].forEach.call($('scope').children, function (b) {
    b.onclick = function () {
      [].forEach.call($('scope').children, function (x) { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', x === b); });
      summary(); preview();
    };
  });
  $('pv-face').addEventListener('change', preview);
  $('pv-text').addEventListener('input', preview);
  sizeLabel(); weightLabel();

  /* ── 预览 ── */
  function preview() {
    if (!info || !ready) return;
    clearTimeout(pvTimer);
    pvTimer = setTimeout(function () {
      if (busy) return;
      var o = opts(), face = +$('pv-face').value, text = $('pv-text').value.slice(0, 40) || '国永';
      var fg = info.faces[face] ? info.faces[face].group : 0;
      var wg = o.only_groups || o.weight_groups;
      var w = o.weight && (!wg || wg.indexOf(fg) >= 0) ? o.weight : 0;
      var sc = !o.only_groups || o.only_groups.indexOf(fg) >= 0 ? o.scale : 1;
      var lat = o.latin_src && (!o.only_groups || o.only_groups.indexOf(fg) >= 0);
      var pt = o.port_src && o.port_groups.indexOf(fg) >= 0 && (!o.only_groups || o.only_groups.indexOf(fg) >= 0);
      var bref = null;
      if (o.fixbold && o.fixbold_groups.indexOf(fg) >= 0 && (!o.only_groups || o.only_groups.indexOf(fg) >= 0) && blurRefs[fg] != null) {
        var ord = info.faces[face].ordering;
        var cand = info.faces.filter(function (x) { return x.group === blurRefs[fg]; });
        var rf = cand.filter(function (x) { return x.ordering === ord && x.name.charAt(0) !== '.'; })[0] || cand[0];
        if (rf) bref = rf.index;
      }
      W.postMessage({ type: 'preview', seq: ++seq, face: face, text: text, scale: sc, weight: w, scope: o.scope,
        latin: lat ? o.latin_src : null, lsize: o.latin_size, ldy: o.latin_dy, bref: bref, carve: o.fixbold_carve, port: pt ? o.port_src : null, pscope: o.port_scope });
    }, 160);
  }
  var NS = 'http://www.w3.org/2000/svg';
  function drawPreview(d) {
    var box = $('pv'); box.innerHTML = '';
    var asc = d.ascent, desc = d.descent, h = asc - desc, pad = d.upem * 0.06;
    var wmax = Math.max(d.rows[0].width, d.rows[1].width, d.upem) + pad * 2;
    ['Before', 'After'].forEach(function (cap, i) {
      var fig = el('figure'); fig.appendChild(el('figcaption', null, cap));
      var svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('viewBox', [-pad, -asc, wmax, h].join(' '));
      svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', cap + ' preview');
      var g = document.createElementNS(NS, 'g'); g.setAttribute('transform', 'scale(1,-1)');
      [[0, 'base'], [asc - 1, 'guide'], [desc + 1, 'guide']].forEach(function (l) {
        var ln = document.createElementNS(NS, 'line');
        ln.setAttribute('x1', -pad); ln.setAttribute('x2', wmax); ln.setAttribute('y1', l[0]); ln.setAttribute('y2', l[0]);
        ln.setAttribute('class', l[1]); g.appendChild(ln);
      });
      d.rows[i].parts.forEach(function (p) {
        var path = document.createElementNS(NS, 'path');
        path.setAttribute('d', p[0]); path.setAttribute('fill', 'currentColor');
        path.setAttribute('transform', 'translate(' + p[1] + ',' + p[3] + ') scale(' + p[2] + ')');
        g.appendChild(path);
      });
      svg.appendChild(g); fig.appendChild(svg); box.appendChild(fig);
    });
  }

  /* ── 处理 ── */
  function clock() {
    var s = Math.round((Date.now() - t0) / 1000);
    $('p-time').textContent = Math.floor(s / 60) + ':' + ('0' + s % 60).slice(-2);
  }
  function progress(stage, done, total) {
    $('p-stage').textContent = stage;
    var bar = $('p-bar').parentNode;
    if (total > 0) {
      bar.classList.remove('busy'); $('p-bar').style.width = (done / total * 100).toFixed(1) + '%';
      $('p-detail').textContent = fmt(done) + ' / ' + fmt(total) + ' 个字形';
    } else { bar.classList.add('busy'); $('p-detail').textContent = ''; }
  }
  function resetDone() {
    $('done').hidden = true; $('err').hidden = true;
    if (outURL) { URL.revokeObjectURL(outURL); outURL = null; $('dl').removeAttribute('href'); }
  }
  $('go').addEventListener('click', function () {
    if (!info || busy) return;
    resetDone(); busy = true; $('go').disabled = true;
    $('prog').hidden = false; progress('准备', 0, 0);
    t0 = Date.now(); clock(); tick = setInterval(clock, 1000);
    var o = opts(); curKey = (o.weight || o.fixbold) ? paramKey(o) : '';
    var g = gen, w = W, key = curKey;
    runCtx = { opts: o, file: file, key: key };
    var send = function (resume) {
      if (g !== gen || w !== W || !runCtx) return;  // 已取消或换了文件
      var bufs = resume.map(function (r) { return r.data; });
      w.postMessage({ type: 'run', opts: o, resume: resume }, bufs);
    };
    if (!key) { send([]); return; }
    ckList(key).then(function (list) {
      if (list.length) progress('读取上次保存的进度（' + list.length + ' 批）', 0, 0);
      send(list.map(function (r) { return { name: r.key.slice(key.length) + '.bin', data: r.data }; }));
    }).catch(function () { send([]); });
  });
  $('cancel').addEventListener('click', function () {
    if (!busy) return;
    W.terminate(); runCtx = null; curKey = ''; stop(); env('已取消，重新准备运行环境…');
    info = null; $('go').disabled = true; $('go-s').textContent = '正在重新读取字体';
    start();
  });
  function stop() { busy = false; clearInterval(tick); $('prog').hidden = true; }
  function finish(res, buf) {
    var ctx = runCtx; runCtx = null;
    stop();
    var blob = new Blob([buf], { type: 'application/octet-stream' }); outBlob = blob;
    var lastOpts = ctx.opts, rf = ctx.file;
    if (lastOpts.only_groups) lastOpts.only_groups.forEach(function (g) { doneGroups[g] = 1; });
    // 只清这次用过的存档：单字重模式只清处理过的组，其他组和其他参数的进度留着
    if (ctx.key) {
      if (lastOpts.only_groups) lastOpts.only_groups.forEach(function (g) { ckDel(ctx.key + 'g' + g + '_'); ckDel(ctx.key + 'g' + (g + 1000) + '_'); });
      else ckDel(ctx.key);
    }
    curKey = '';
    outURL = URL.createObjectURL(blob);
    var a = $('dl'); a.href = outURL; a.download = rf.name;
    $('dl-t').firstChild.nodeValue = '下载 ' + rf.name;
    $('dl-s').textContent = mb(res.size) + ' · 用时 ' + Math.round(res.seconds) + ' 秒';
    var ul = $('report'); ul.innerHTML = '';
    res.groups.forEach(function (g) {
      if (g.skipped) return;
      var lines = [];
      if (g.port) lines.push('移植 ' + fmt(g.port[0]) + ' 个字形' + (g.port[2] ? '（来自 ' + g.port[2] + '）' : '') + (g.port[1] ? '，' + fmt(g.port[1]) + ' 个那边没有，保持原样' : ''));
      if (g.port_skip) lines.push('没移植：' + g.port_skip);
      if (g.blur) lines.push(g.blur[4] ? '没修糊字：' + g.blur[4] : g.blur[1] ? '修糊字 ' + fmt(g.blur[2]) + ' 个：' + g.blur[1].slice(0, 30) + (g.blur[1].length > 30 ? '…' : '') + (g.blur[3] ? '（' + fmt(g.blur[3]) + ' 个用的是上次保存的进度）' : '') : '比对了 ' + fmt(g.blur[0]) + ' 个字，没有糊字');
      if (g.blur_skip) lines.push('没修糊字：' + g.blur_skip);
      if (g.latin) lines.push('换英数 ' + fmt(g.latin[0]) + ' 个字' + (g.latin[1] ? '（来自 ' + g.latin[1] + '）' : ''));
      if (g.weight) lines.push('调粗细 ' + fmt(g.weight[0]) + ' 个字形' + (g.weight[1] ? '，' + fmt(g.weight[1]) + ' 个改了会破形，保持原样' : '') + (g.weight[2] ? '（' + fmt(g.weight[2]) + ' 个用的是上次保存的进度）' : ''));
      if (g.weight_skip) lines.push('没调粗细：' + g.weight_skip);
      if (g.shift != null) lines.push('缩放后上移 ' + g.shift + ' 单位');
      if (g.reorder) lines.push(g.reorder[2] === 'already' ? '字形号原本就排好了' : '重排为 ' + fmt(g.reorder[0]) + ' 个字形');
      if (g.gidcid) lines.push('字形号 = GB1 编号：' + fmt(g.gidcid[0]) + ' / ' + fmt(g.gidcid[1]) + ' 字');
      var c = g.cidg || {}; var ck = Object.keys(c);
      if (ck.length) lines.push('cidg：' + ck.map(function (k) { return k + ' ' + fmt(c[k]) + ' 字'; }).join('，'));
      if (!lines.length) lines.push('只改了字重标记或没有改动');
      var li = el('li'); li.appendChild(el('b', null, g.faces.filter(function (n) { return n.charAt(0) !== '.'; }).join('、') || g.faces.join('、')));
      li.appendChild(el('span', null, lines.join('；')));
      ul.appendChild(li);
    });
    var left = info ? info.groups - Object.keys(doneGroups).length : 0;
    $('next').hidden = !(lastOpts.only_groups && left > 0);
    if (lastOpts.only_groups) {
      var li2 = el('li'); li2.appendChild(el('b', null, '其他字重没动'));
      li2.appendChild(el('span', null, left > 0 ? '还有 ' + left + ' 个字重没处理。点「接着处理下一个字重」，或者下载后再选这个新文件。' : '字重都处理完了，下载就行。'));
      ul.appendChild(li2);
    }
    $('sha').textContent = 'SHA-256 ' + res.sha256;
    $('done').hidden = false;
    summary(); preview();
  }
  $('next').addEventListener('click', function () {
    if (!outBlob || busy) return;
    var nf = new File([outBlob], file.name, { type: 'application/octet-stream', lastModified: Date.now() });
    chaining = true; pick(nf);
  });
  function fail(msg) {
    if (!ready) env(msg.replace(/^MEMORY:/, ''), 'bad');
    var mem = /^MEMORY:/.test(msg);
    var wasRun = busy && !$('prog').hidden;
    runCtx = null; curKey = '';
    stop();
    var e = $('err'); e.hidden = false; e.innerHTML = '';
    e.appendChild(el('p', null, mem ? '内存不够，浏览器把处理停了。换电脑，或者少选几个字重。' : '出错了：' + msg));
    if (mem || wasRun) { try { W.terminate(); } catch (x) {} info = null; start(); }
    else summary();
  }

  start();
})();
(function () {
  var tb = document.querySelector('.topbar'); if (!tb) return;
  function on() { tb.classList.toggle('scrolled', window.scrollY > 90); }
  window.addEventListener('scroll', on, { passive: true }); on();
})();
