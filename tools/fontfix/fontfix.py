# iOS 替换字体修复：在浏览器（Pyodide）或本机 Python 里运行。
# 字形号按 Adobe-GB1 重排（微信 PDF）、补 cidg、补字重标记、等比缩放、调粗细。
# 算法来自 doimty/hark-skills skills/ios-font-pack/scripts（reorder2 / cidg2 / shrink / thin / rebold / fixwind）。
import re, struct, hashlib, io, copy, gc, time, math
try:
    import numpy as np
except Exception:
    np = None

try:
    import pyclipper
except Exception:  # 没有 pyclipper 时只能缩放
    pyclipper = None

from fontTools.ttLib import TTFont
from fontTools.pens.basePen import BasePen
from fontTools.pens.ttGlyphPen import TTGlyphPen

VERSION = '1.0'
SC = 16  # pyclipper 用整数，坐标放大 16 倍

# ───────── 进度 / 取消 ─────────
_progress = None
def set_progress(fn):
    global _progress
    _progress = fn
_last = [0.0]
def report(stage, done=0, total=0, force=False):
    if _progress is None: return
    now = time.time()
    if not force and now - _last[0] < 0.25 and done and done < total: return
    _last[0] = now
    _progress(stage, done, total)

# ───────── CMap（cid→unicode）─────────
_cmaps = {}
def load_cmap(path, key):
    s = open(path, encoding='latin-1').read(); m = {}
    for blk in re.findall(r'begincidrange(.*?)endcidrange', s, re.S):
        for a, b, c in re.findall(r'<([0-9a-f]+)>\s*<([0-9a-f]+)>\s*(\d+)', blk):
            a, b, c = int(a, 16), int(b, 16), int(c)
            for u in range(a, b + 1): m.setdefault(c + u - a, []).append(u)
    for blk in re.findall(r'begincidchar(.*?)endcidchar', s, re.S):
        for a, c in re.findall(r'<([0-9a-f]+)>\s*(\d+)', blk): m.setdefault(int(c), []).append(int(a, 16))
    _cmaps[key] = m
ROS = {'GB1': (4, 6), 'CNS1': (2, 7)}  # ordering → (id, supplement)

# ───────── sfnt / ttc 读写 ─────────
def faces_of(b):
    if b[:4] == b'ttcf':
        n = struct.unpack('>I', b[8:12])[0]
        return list(struct.unpack('>%dI' % n, b[12:12 + 4 * n])), True
    return [0], False
def recs(b, o):
    nt = struct.unpack('>H', b[o + 4:o + 6])[0]; r = {}
    for k in range(nt):
        e = o + 12 + 16 * k
        r[bytes(b[e:e + 4])] = struct.unpack('>III', b[e + 4:e + 16])
    return r
def pad(x): return x + b'\0' * ((-len(x)) % 4)
def csum(x):
    x = pad(x); return sum(struct.unpack('>%dI' % (len(x) // 4), x)) & 0xffffffff
def write_fonts(faces, as_ttc):
    """faces: [(sfntVersion bytes4, {tag: bytes})]"""
    if not as_ttc:
        sf, tabs = faces[0]; tags = sorted(tabs); nt = len(tags); es = 1
        while es * 2 <= nt: es *= 2
        hdr = sf + struct.pack('>HHHH', nt, es * 16, es.bit_length() - 1, nt * 16 - es * 16)
        pos = 12 + 16 * nt; d = bytearray(); body = bytearray()
        if b'head' in tabs:
            h = bytearray(tabs[b'head']); h[8:12] = b'\0\0\0\0'; tabs = dict(tabs); tabs[b'head'] = bytes(h)
        for t in tags:
            data = tabs[t]; d += t + struct.pack('>III', csum(data), pos + len(body), len(data)); body += pad(data)
        out = bytearray(hdr + d + body)
        if b'head' in tabs:
            adj = (0xB1B0AFBA - csum(bytes(out))) & 0xffffffff
            ho = None
            for k in range(nt):
                e = 12 + 16 * k
                if out[e:e + 4] == b'head':
                    ho = struct.unpack('>I', out[e + 8:e + 12])[0]
            out[ho + 8:ho + 12] = struct.pack('>I', adj)
        return bytes(out)
    n = len(faces); hdrlen = 12 + 4 * n
    dirs = sum(12 + 16 * len(t) for _, t in faces); base = hdrlen + dirs; base += (-base) % 4
    body = bytearray(); pos = {}
    for _, tabs in faces:
        for tag, data in tabs.items():
            k = hashlib.sha1(data).digest()
            if k not in pos: pos[k] = (csum(data), base + len(body), len(data)); body += pad(data)
    out = bytearray(b'ttcf' + struct.pack('>HHI', 1, 0, n)); d = bytearray(); no = []
    for sf, tabs in faces:
        no.append(hdrlen + len(d)); tags = sorted(tabs); nt = len(tags); es = 1
        while es * 2 <= nt: es *= 2
        d += sf + struct.pack('>HHHH', nt, es * 16, es.bit_length() - 1, nt * 16 - es * 16)
        for tg in tags: d += tg + struct.pack('>III', *pos[hashlib.sha1(tabs[tg]).digest()])
    out += struct.pack('>%dI' % n, *no) + d; out += b'\0' * ((-len(out)) % 4)
    assert len(out) == base
    out += body
    return bytes(out)

# ───────── 名称、字重、文字集 ─────────
WEIGHTS = [('ultralight', 100), ('extralight', 200), ('thin', 200), ('light', 300), ('semibold', 600), ('demibold', 600),
           ('medium', 500), ('extrabold', 800), ('heavy', 800), ('black', 900), ('bold', 700), ('regular', 400), ('book', 400), ('normal', 400)]
PF_W = [400, 500, 600, 300, 200, 100]
def weight_of(name, idx, nfaces):
    s = name.lower().replace(' ', '').replace('-', '')
    for k, v in WEIGHTS:
        if k in s: return v
    if nfaces == 36: return PF_W[(idx % 18) // 3]
    return None
def ordering_of(f):
    fam = (f['name'].getDebugName(1) or '') + ' ' + (f['name'].getDebugName(4) or '')
    toks = re.findall(r'[A-Za-z]+', fam)
    if 'SC' in toks or 'GB' in toks: return 'GB1'
    if 'TC' in toks or 'HK' in toks or 'MO' in toks: return 'CNS1'
    cm = f.getBestCmap() or {}
    if 0x4E2D in cm: return 'GB1'
    return None

# ───────── 检查 ─────────
def inspect(path):
    b = open(path, 'rb').read(); offs, ttc = faces_of(b); faces = []
    groups = {}
    for i, o in enumerate(offs):
        r = recs(b, o); key = r[b'glyf'][1] if b'glyf' in r else ('cff', i)
        groups.setdefault(key, []).append(i)
    gstats = {}
    for key, idxs in groups.items():
        f = TTFont(path, fontNumber=idxs[0] if ttc else -1, lazy=True)
        cm = f.getBestCmap() or {}; order = None
        ok = tot = 0; orde = ordering_of(f)
        if 'GB1' in _cmaps and 0x4E2D in cm:
            go = f.getGlyphOrder(); gid = {g: j for j, g in enumerate(go)}
            for cid, us in _cmaps['GB1'].items():
                u = us[0]
                if u in cm: tot += 1; ok += gid[cm[u]] == cid
        hh = f['hhea'] if 'hhea' in f else None
        gstats[key] = dict(glyphs=f['maxp'].numGlyphs, ascent=hh.ascent if hh else 0, descent=hh.descent if hh else 0, cjk=0x4E2D in cm, gidcid=ok, gidcid_total=tot,
                           outlines='glyf' if 'glyf' in f else ('CFF' if 'CFF ' in f else '?'), var='gvar' in f)
        f.close()
    for i, o in enumerate(offs):
        r = recs(b, o); key = r[b'glyf'][1] if b'glyf' in r else ('cff', i)
        f = TTFont(path, fontNumber=i if ttc else -1, lazy=True)
        name = f['name'].getDebugName(4) or f['name'].getDebugName(1) or ('#%d' % i)
        faces.append(dict(index=i, name=name, weight=f['OS/2'].usWeightClass if 'OS/2' in f else None,
                          want=weight_of(name, i, len(offs)), cidg=b'cidg' in r, ordering=ordering_of(f),
                          group=list(groups).index(key), upem=f['head'].unitsPerEm, **gstats[key]))
        f.close()
    return dict(ttc=ttc, size=len(b), faces=faces, groups=len(groups), pyclipper=pyclipper is not None)

# ───────── 1. 等比缩放（shrink.py）─────────
_lab = ['']
def _otr(v, S): return int(math.floor(v * S + 0.5))
def shrink(f, S):
    """字形、字宽、字距等比缩 S，再整体上移 行框中心×(1−S)；UPM 与行高不变。
    glyf 坐标用 numpy 原地批量变换，其余表交给 fontTools 的 ScalerVisitor。"""
    from fontTools.ttLib.scaleUpem import ScalerVisitor
    upem = f['head'].unitsPerEm; keep = {}
    for t, attrs in (('hhea', ('ascent', 'descent', 'lineGap')), ('vhea', ('ascent', 'descent', 'lineGap')),
                     ('OS/2', ('sTypoAscender', 'sTypoDescender', 'sTypoLineGap', 'usWinAscent', 'usWinDescent'))):
        if t in f: keep[t] = {a: getattr(f[t], a) for a in attrs if hasattr(f[t], a)}
    dy = round((keep['hhea']['ascent'] + keep['hhea']['descent']) / 2 * (1 - S))
    v = ScalerVisitor(S); v.font = f
    for tag in f.keys():
        if tag in ('GlyphOrder', 'glyf', 'loca') or (tag == 'glyf' and np is None): continue
        v.visit(f[tag])
    simple = set()
    if 'glyf' in f:
        gl = f['glyf']; order = f.getGlyphOrder(); tot = len(order)
        for k, name in enumerate(order):
            if k % 2000 == 0: report(_lab[0] + '等比缩放', k, tot)
            g = gl[name]
            if g.isComposite():
                for c in g.components: c.x = _otr(c.x, S); c.y = _otr(c.y, S)
                for at in ('xMin', 'xMax', 'yMin', 'yMax'):
                    if hasattr(g, at): setattr(g, at, _otr(getattr(g, at), S))
                continue
            if getattr(g, 'numberOfContours', 0) <= 0: continue
            co = g.coordinates
            if np is not None and getattr(co, '_a', None) is not None and co._a.typecode == 'd' and len(co._a):
                a = np.frombuffer(co._a, dtype=np.float64)   # 直接改原数组，一次算完整个字形
                a *= S; np.floor(a + 0.5, out=a); a[1::2] += dy
                xs = a[0::2]; ys = a[1::2]
                g.xMin, g.xMax, g.yMin, g.yMax = int(xs.min()), int(xs.max()), int(ys.min()), int(ys.max())
            else:
                for i, (x, y) in enumerate(co): co[i] = _otr(x, S), _otr(y, S) + dy
                g.recalcBounds(gl)
            simple.add(name)
        report(_lab[0] + '等比缩放', tot, tot, True)
    f['head'].unitsPerEm = upem
    for t, d in keep.items():
        for a, val in d.items(): setattr(f[t], a, val)
    if 'vmtx' in f and simple:
        vm = f['vmtx'].metrics
        for g, (adv, tsb) in list(vm.items()):
            if g in simple: vm[g] = (adv, tsb - dy)
    return dy

# ───────── 2. 调粗细（thin.py / rebold.py / fixwind.py）─────────
class FP(BasePen):
    def __init__(s, gs=None): BasePen.__init__(s, gs); s.polys = []; s.cur = []
    def _moveTo(s, p): s.cur = [p]
    def _lineTo(s, p): s.cur.append(p)
    def _qCurveToOne(s, a, b):
        p0 = s.cur[-1]
        for i in range(1, 7):
            t = i / 6; s.cur.append(((1-t)**2*p0[0]+2*(1-t)*t*a[0]+t*t*b[0], (1-t)**2*p0[1]+2*(1-t)*t*a[1]+t*t*b[1]))
    def _curveToOne(s, a, b, c):
        p0 = s.cur[-1]
        for i in range(1, 9):
            t = i / 8; s.cur.append(((1-t)**3*p0[0]+3*(1-t)**2*t*a[0]+3*(1-t)*t*t*b[0]+t**3*c[0], (1-t)**3*p0[1]+3*(1-t)**2*t*a[1]+3*(1-t)*t*t*b[1]+t**3*c[1]))
    def _closePath(s):
        if len(s.cur) > 2: s.polys.append([(round(x*SC), round(y*SC)) for x, y in s.cur])
        s.cur = []
    _endPath = _closePath

def _nz_union(polys):
    c = pyclipper.Pyclipper(); c.AddPaths(polys, pyclipper.PT_SUBJECT, True)
    return c.Execute(pyclipper.CT_UNION, pyclipper.PFT_NONZERO, pyclipper.PFT_NONZERO)
def norm_union(polys):
    """先统一轮廓方向再合并（fixwind.py）：¥€£ 这类反向横杠不会变空洞。
    按嵌套层级判断：被「外轮廓」包住且方向相反的才是洞；洞里的（如「国」里的「玉」）仍是笔画。"""
    n = len(polys); ar = [abs(pyclipper.Area(p)) for p in polys]; ori = [pyclipper.Orientation(p) for p in polys]
    order = sorted(range(n), key=lambda i: -ar[i]); role = {}; outs = []; holes_ = []
    for k, i in enumerate(order):
        p = polys[i]; cont = None
        for j in order[:k]:
            if ar[j] <= ar[i]: continue
            if all(pyclipper.PointInPolygon(pt, polys[j]) != 0 for pt in p[::max(1, len(p) // 12)]):
                cont = j  # order 按面积从大到小，最后命中的是最小的容器
        if cont is not None and role[cont] == 'outer' and ori[cont] != ori[i]:
            role[i] = 'hole'; holes_.append(p if ori[i] else p[::-1])
        else:
            role[i] = 'outer'; outs.append(p if ori[i] else p[::-1])
    c = pyclipper.Pyclipper(); c.AddPaths(outs, pyclipper.PT_SUBJECT, True)
    if holes_:
        c.AddPaths(holes_, pyclipper.PT_CLIP, True)
        res = c.Execute(pyclipper.CT_DIFFERENCE, pyclipper.PFT_NONZERO, pyclipper.PFT_NONZERO)
    else:
        res = c.Execute(pyclipper.CT_UNION, pyclipper.PFT_NONZERO, pyclipper.PFT_NONZERO)
    # 保险：比系统按非零规则画出来的墨还少，说明判断错了，退回普通合并
    nz = _nz_union(polys)
    if sum(pyclipper.Area(q) for q in res) < 0.995 * sum(pyclipper.Area(q) for q in nz): return nz
    return res
def _off(paths, d, jt=None, ml=2.0):
    o = pyclipper.PyclipperOffset(miter_limit=ml, arc_tolerance=0.3 * SC)
    o.AddPaths(paths, pyclipper.JT_MITER if jt is None else jt, pyclipper.ET_CLOSEDPOLYGON); return o.Execute(d)
def _clip(a, b, op):
    c = pyclipper.Pyclipper(); c.AddPaths(a, pyclipper.PT_SUBJECT, True)
    if b: c.AddPaths(b, pyclipper.PT_CLIP, True)
    return c.Execute(op, pyclipper.PFT_NONZERO, pyclipper.PFT_NONZERO)
def thin_keep_bars(base, d, k=0.3):
    t = _off(base, -d)
    opened = _off(_off(base, -1.7 * d), 1.7 * d)          # 粗的部分
    bars = _clip(base, opened, pyclipper.CT_DIFFERENCE)    # 细横杠
    if not bars: return t
    keep = _off(bars, -k * d)
    return _clip(t, keep, pyclipper.CT_UNION)

class Weight:
    def __init__(s, upem, per_mille):
        s.u = upem / 1000.0; s.d = per_mille * s.u  # 字体单位
        s.big = 150 * SC * SC * s.u * s.u
    def area(s, ps): return sum(pyclipper.Area(p) for p in ps) / SC / SC
    def holes(s, ps): return sum(1 for p in ps if abs(pyclipper.Area(p)) > s.big and not pyclipper.Orientation(p))
    def outer(s, ps): return sum(1 for p in ps if abs(pyclipper.Area(p)) > s.big and pyclipper.Orientation(p))
    def glyph(s, polys):
        base = norm_union(polys)
        if not base: return None
        h0 = s.holes(base); a0 = s.area(base); o0 = s.outer(base)
        if s.d < 0:
            d = -s.d
            res = pyclipper.CleanPolygons(thin_keep_bars(base, d * SC), 0.6 * SC)
            if not res or s.holes(res) < h0 or s.outer(res) < o0 or s.area(res) < 0.45 * a0: return None
            return res
        # 加粗：尖角外扩，笔画快碰上时逐级减小，洞不许被堵死
        for f in (1.0, 0.85, 0.7, 0.55, 0.4, 0.25):
            d = s.d * f
            res = _off(base, d * SC, ml=2.5)
            if s.holes(res) < h0: continue
            clo = _off(_off(base, (d + 2 * s.u) * SC, pyclipper.JT_ROUND, 2.5), -(d + 2 * s.u) * SC, None, 2.5)
            if s.area(clo) - a0 > 300 * s.u * s.u: continue
            r = 2.0 * s.u * SC  # 2 单位微圆角
            res2 = _off(_off(res, -r, None, 2.5), r, pyclipper.JT_ROUND, 2.5)
            if s.holes(res2) >= h0 and res2: res = res2
            return res
        return None

def to_glyph(paths):
    p = TTGlyphPen(None); n = 0
    for poly in paths:
        pts = [(round(x / SC), round(y / SC)) for x, y in poly]
        if not pts: continue
        dd = [pts[0]] + [q for i, q in enumerate(pts[1:]) if q != pts[i]]
        if len(dd) > 1 and dd[-1] == dd[0]: dd.pop()
        if len(dd) < 3: continue
        p.moveTo(dd[0]); [p.lineTo(q) for q in dd[1:]]; p.closePath(); n += 1
    if not n: return None
    g = p.glyph()
    return g if getattr(g, 'numberOfContours', 0) > 0 else None

# 续跑：每处理 BATCH 个字形，把结果打包交给页面存起来（IndexedDB）；下次同一文件、同样参数直接用
BATCH = 400
_ckpt = None
def set_checkpoint(fn):
    global _ckpt
    _ckpt = fn
def pack_batch(items):
    out = bytearray()
    for n, data in items:
        nb = n.encode('utf-8'); out += struct.pack('>H', len(nb)) + nb + struct.pack('>I', len(data)) + data
    return bytes(out)
def unpack_batch(b, into):
    i = 0
    while i < len(b):
        ln = struct.unpack('>H', b[i:i + 2])[0]; i += 2; n = b[i:i + ln].decode('utf-8'); i += ln
        ld = struct.unpack('>I', b[i:i + 4])[0]; i += 4; into[n] = bytes(b[i:i + ld]); i += ld
    return into

def adjust_weight(f, per_mille, scope, label='', group=0, resume=None):
    """resume: {字形名: 已算好的字形数据（空 = 改了会破形，保持原样）}"""
    from fontTools.ttLib.tables._g_l_y_f import Glyph
    gl = f['glyf']; hm = f['hmtx'].metrics; vm = f['vmtx'].metrics if 'vmtx' in f else None
    W = Weight(f['head'].unitsPerEm, per_mille)
    names = f.getGlyphOrder()
    if scope == 'latin':
        ok = {g for u, g in (f.getBestCmap() or {}).items() if u < 0x2E80}
        names = [n for n in names if n in ok]
    names = [n for n in names if not gl[n].isComposite() and getattr(gl[n], 'numberOfContours', 0) > 0]
    resume = resume or {}
    done = kept = reused = 0; tot = len(names); batch = []; bidx = len(resume)  # 续跑时编号接在后面，不覆盖旧存档
    def put(n, ng, g):
        oy = getattr(g, 'yMax', 0); ng.recalcBounds(gl); gl[n] = ng
        hm[n] = (hm[n][0], ng.xMin)
        if vm is not None and n in vm: vm[n] = (vm[n][0], vm[n][1] + (oy - ng.yMax))
    for k, n in enumerate(names):
        if k % 50 == 0: report(label + '调粗细', k, tot)
        g = gl[n]
        if n in resume:
            data = resume[n]; reused += 1
            if not data: kept += 1
            else:
                ng = Glyph(data); ng.expand(gl); put(n, ng, g); done += 1
        else:
            fp = FP(); g.draw(fp, gl)
            if not fp.polys: continue
            try: res = W.glyph(fp.polys)
            except Exception: res = None
            ng = to_glyph(res) if res else None
            if ng is None:
                kept += 1; batch.append((n, b''))
            else:
                put(n, ng, g); done += 1
                batch.append((n, ng.compile(gl)))
        if _ckpt is not None and (len(batch) >= BATCH or (k == tot - 1 and batch)):
            _ckpt(group, bidx, pack_batch(batch)); bidx += 1; batch = []
    report(label + '调粗细', tot, tot, True)
    for t in ('gvar', 'cvar'):  # 变体增量和新轮廓点数对不上
        if t in f: del f[t]
    return done, kept, reused

# ───────── 3. 重排字形号：第 N 号字形 = GB1 CID N（reorder2.py）─────────
def reorder(f):
    c2u = {cid: us[0] for cid, us in _cmaps['GB1'].items()}
    ok, tot = gidcid_ok(f)
    if tot and ok >= tot * 0.99: return f['maxp'].numGlyphs, ok, 'already'
    old = f.getGlyphOrder(); cm = f.getBestCmap(); oi = {g: i for i, g in enumerate(old)}
    maxcid = max(c2u); plan = [0]
    for cid in range(1, maxcid + 1):
        u = c2u.get(cid); plan.append(oi[cm[u]] if u is not None and u in cm else None)
    used = set(x for x in plan if x is not None); plan += [i for i in range(len(old)) if i not in used]
    glyf = f['glyf']; hm = f['hmtx'].metrics; vm = f['vmtx'].metrics if 'vmtx' in f else None
    upem = f['head'].unitsPerEm
    seen = set(); new = []; empty = TTGlyphPen(None).glyph(); taken = set(old)
    def uniq(n):
        m = n; j = 1
        while m in taken: m = '%s.%d' % (n, j); j += 1
        taken.add(m); return m
    for k, g in enumerate(plan):
        if g is None:
            n = uniq('gb1cid%05d' % k); glyf.glyphs[n] = copy.deepcopy(empty); hm[n] = (upem, 0)
            if vm is not None: vm[n] = (upem, 0)
        elif g in seen:
            src = old[g]; n = uniq('%s.gb1_%d' % (src, k)); glyf.glyphs[n] = copy.deepcopy(glyf[src]); hm[n] = hm[src]
            if vm is not None: vm[n] = vm[src]
        else: seen.add(g); n = old[g]
        new.append(n)
    f.setGlyphOrder(new); glyf.glyphOrder = new; f['maxp'].numGlyphs = len(new)
    if 'post' in f: f['post'].formatType = 3.0
    if 'cidg' in f: del f['cidg']
    hit = sum(1 for cid, u in c2u.items() if u in cm)
    return len(new), hit, 'done'

# ───────── 4. cidg（cidg2.py）─────────
def build_cidg(f, ordering):
    m = _cmaps[ordering]; oid, sup = ROS[ordering]
    cm = f.getBestCmap() or {}; go = f.getGlyphOrder(); gid = {g: j for j, g in enumerate(go)}
    cnt = max(m) + 1; arr = [0xFFFF] * cnt; arr[0] = 0; hit = 0
    for cid, us in m.items():
        for u in us:
            if u in cm: arr[cid] = gid[cm[u]]; hit += 1; break
    body = (struct.pack('>HHIH', 0, 0, 0, 0) + b'Adobe'.ljust(64, b'\0') + struct.pack('>H', oid) +
            ordering.encode().ljust(64, b'\0') + struct.pack('>HH', sup, cnt) + struct.pack('>%dH' % cnt, *arr))
    body = body[:4] + struct.pack('>I', len(body)) + body[8:]
    return body, hit

def gidcid_ok(f):
    cm = f.getBestCmap() or {}; go = f.getGlyphOrder(); gid = {g: j for j, g in enumerate(go)}
    ok = tot = 0
    for cid, us in _cmaps['GB1'].items():
        if us[0] in cm: tot += 1; ok += gid[cm[us[0]]] == cid
    return ok, tot

# ───────── 5. 英数替换（pk.py）：从英文字体取轮廓，按字高等比换进来，字宽同比 ─────────
LATIN = list(range(0x21, 0x7F)) + [c for c in range(0xA1, 0x100) if c != 0xAD] + [0x20AC]
_latin = {}
def latin_faces(path):
    """英文字体的各字面：[(字面号, 字重, 名字, 覆盖字数)]"""
    if path in _latin: return _latin[path]
    b = open(path, 'rb').read(); offs, ttc = faces_of(b); out = []
    for i in range(len(offs)):
        f = TTFont(path, fontNumber=i if ttc else -1, lazy=True)
        cm = f.getBestCmap() or {}
        nm = f['name'].getDebugName(4) or f['name'].getDebugName(1) or ('#%d' % i)
        w = f['OS/2'].usWeightClass if 'OS/2' in f else 400
        out.append((i if ttc else -1, w, nm, sum(1 for u in LATIN if u in cm)))
        f.close()
    _latin[path] = out
    return out
def inspect_latin(path):
    fs = latin_faces(path)
    return dict(faces=[dict(index=i, weight=w, name=n, cover=c) for i, w, n, c in fs])
_lsrc = {}
def latin_src(path, weight):
    fs = [x for x in latin_faces(path) if x[3]]
    if not fs: return None
    vis = [x for x in fs if not x[2].startswith('.')] or fs
    idx = min(vis, key=lambda x: (abs(x[1] - (weight or 400)), x[0]))[0]
    key = (path, idx)
    if key not in _lsrc: _lsrc[key] = TTFont(path, fontNumber=idx, lazy=True)
    return _lsrc[key]
def latin_pen_draw(src, u, target_upem, size, dy, pen):
    """把英文字体里 u 的轮廓画到 pen（目标字体单位）；返回字宽，没有这个字返回 None"""
    from fontTools.pens.transformPen import TransformPen
    cm = src.getBestCmap() or {}
    if u not in cm: return None
    from fontTools.pens.recordingPen import DecomposingRecordingPen
    gs = src.getGlyphSet(); g = gs[cm[u]]
    s = target_upem / src['head'].unitsPerEm * size
    rec = DecomposingRecordingPen(gs)  # 复合字（é、ü…）先展开成轮廓，不引用英文字体里的部件名
    g.draw(rec)
    rec.replay(TransformPen(pen, (s, 0, 0, s, 0, dy)))
    return g.width * s
def swap_latin(f, src, size=1.0, dy_pm=0.0):
    from fontTools.pens.cu2quPen import Cu2QuPen
    gl = f['glyf']; hm = f['hmtx'].metrics; vm = f['vmtx'].metrics if 'vmtx' in f else None
    cm = f.getBestCmap() or {}; upem = f['head'].unitsPerEm; dy = dy_pm * upem / 1000.0
    cff = 'glyf' not in src; n = 0; done = set()
    for u in LATIN:
        if u not in cm: continue
        name = cm[u]
        if name in done: continue
        pen = TTGlyphPen(None)
        dst = Cu2QuPen(pen, max_err=1.0 * upem / 1000, reverse_direction=True) if cff else pen
        try:
            adv = latin_pen_draw(src, u, upem, size, dy, dst)
            if adv is None: continue
            g = pen.glyph(); g.recalcBounds(gl)
        except Exception: continue
        old = gl[name]; oy = getattr(old, 'yMax', None)
        gl[name] = g; hm[name] = (int(round(adv)), getattr(g, 'xMin', 0))
        if vm is not None and name in vm and oy is not None and hasattr(g, 'yMax'):
            vm[name] = (vm[name][0], vm[name][1] + (oy - g.yMax))
        done.add(name); n += 1
    return n

# ───────── 总流程 ─────────
def process(src, dst, opts):
    """opts: reorder, cidg, weightmark (bool); scale (0.7–1.0); weight (‰ em，负=变细);
    scope ('all'|'latin'); weight_groups (只调这些组的粗细，None=全部);
    only_groups (这次只处理这些组，其余原样拷贝——手机一次一个字重); resume ({组号: {字形名: 数据}});
    latin_src (英文字体路径，换英数), latin_size (英数大小倍数), latin_dy (英数上下偏移，‰ em)"""
    t0 = time.time()
    b = open(src, 'rb').read(); offs, ttc = faces_of(b); log = []
    scale = float(opts.get('scale', 1.0)); wt = float(opts.get('weight', 0)); scope = opts.get('scope', 'all')
    if wt and pyclipper is None: raise RuntimeError('没有 pyclipper，无法调粗细')
    groups = {}
    for i, o in enumerate(offs):
        r = recs(b, o); key = r[b'glyf'][1] if b'glyf' in r else ('x', i)
        groups.setdefault(key, []).append(i)
    face_tabs = {}; ng = len(groups)
    only = opts.get('only_groups'); resume = dict(opts.get('resume') or {})
    rd = opts.get('resume_dir')
    if rd:
        import os
        for fn in sorted(os.listdir(rd)):
            m = re.match(r'g(\d+)_b\d+\.bin$', fn)
            if m: unpack_batch(open(os.path.join(rd, fn), 'rb').read(), resume.setdefault(int(m.group(1)), {}))
    for gi, (key, idxs) in enumerate(groups.items()):
        lab = '第 %d/%d 组 · ' % (gi + 1, ng) if ng > 1 else ''
        if only is not None and gi not in only:
            names = []
            for i in idxs:
                r = recs(b, offs[i]); tabs = {tag: bytes(b[o:o + l]) for tag, (cs, o, l) in r.items()}
                if opts.get('weightmark') and b'OS/2' in tabs:
                    fx = TTFont(src, fontNumber=i if ttc else -1, lazy=True); nm = fx['name'].getDebugName(4) or ''; fx.close()
                    w = weight_of(nm, i, len(offs))
                    if w:
                        os2 = bytearray(tabs[b'OS/2']); os2[4:6] = struct.pack('>H', w); tabs[b'OS/2'] = bytes(os2)
                face_tabs[i] = (bytes(b[offs[i]:offs[i] + 4]), tabs)
            log.append({'faces': [], 'skipped': True})
            continue
        report(lab + '读取', 0, 0, True); _lab[0] = lab
        ff = [TTFont(src, fontNumber=i if ttc else -1, lazy=True) for i in idxs]
        names = [x['name'].getDebugName(4) or '' for x in ff]
        # 代表字面：组里有 SC 用 SC
        rep = idxs[0]
        for i, x in zip(idxs, ff):
            if ordering_of(x) == 'GB1' and re.search(r'\bSC\b', x['name'].getDebugName(1) or ''): rep = i; break
        ords = {i: ordering_of(x) for i, x in zip(idxs, ff)}
        for x in ff: x.close()
        f = TTFont(src, fontNumber=rep if ttc else -1, lazy=False)
        isglyf = 'glyf' in f; cm = f.getBestCmap() or {}
        cjk = 0x4E2D in cm
        changed = False; info = {'faces': names}
        wg = opts.get('weight_groups')
        if opts.get('latin_src') and isglyf:
            report(lab + '替换英数', 0, 0, True)
            w0 = None
            for i in idxs:
                fx = TTFont(src, fontNumber=i if ttc else -1, lazy=True)
                if 'OS/2' in fx: w0 = weight_of(fx['name'].getDebugName(4) or '', i, len(offs)) or fx['OS/2'].usWeightClass
                fx.close(); break
            ls = latin_src(opts['latin_src'], w0)
            if ls is not None:
                info['latin'] = (swap_latin(f, ls, float(opts.get('latin_size', 1.0)), float(opts.get('latin_dy', 0))), ls['name'].getDebugName(4) or '')
                changed = True
        if wt and isglyf and (wg is None or gi in wg):
            d, k, ru = adjust_weight(f, wt, scope, lab, gi, resume.get(gi) or resume.get(str(gi)))
            changed = True; info['weight'] = (d, k, ru)
        elif wt and not isglyf: info['weight_skip'] = '不是 TrueType 轮廓'
        if scale < 0.999:
            info['shift'] = shrink(f, scale); changed = True
        if opts.get('reorder') and cjk and isglyf:
            report(lab + '重排字形号', 0, 0, True); info['reorder'] = reorder(f); changed = True
        raw = None
        if changed:
            report(lab + '保存', 0, 0, True)
            bio = io.BytesIO()
            try: f.save(bio)
            except TypeError:  # Helvetica.ttc 这类 cmap 子表重复：保留原 cmap
                del f['cmap']; bio = io.BytesIO(); f.save(bio)
            del f; gc.collect()
            f = TTFont(io.BytesIO(bio.getvalue()), lazy=True)
            raw = {(k.encode() if isinstance(k, str) else k): f.reader[k] for k in f.reader.keys()}
            bio = None
        if cjk and 'GB1' in _cmaps: info['gidcid'] = gidcid_ok(f)
        cidgs = {}
        need_cidg = opts.get('cidg') or (opts.get('reorder') and cjk)
        for i in idxs:
            r = recs(b, offs[i]); tabs = {}
            if raw is None:
                for tag, (cs, o, l) in r.items(): tabs[tag] = bytes(b[o:o + l])
            else:
                for tag, data in raw.items(): tabs[tag] = data
                for tag in (b'name', b'OS/2'):
                    if tag in r: cs, o, l = r[tag]; tabs[tag] = bytes(b[o:o + l])
                if b'cmap' not in raw and b'cmap' in r: cs, o, l = r[b'cmap']; tabs[b'cmap'] = bytes(b[o:o + l])
            tabs.pop(b'cidg', None)
            ordg = ords[i]
            if need_cidg and ordg and ordg in _cmaps:
                if ordg not in cidgs: cidgs[ordg] = build_cidg(f, ordg)
                tabs[b'cidg'] = cidgs[ordg][0]
            elif b'cidg' in r and raw is None:
                cs, o, l = r[b'cidg']; tabs[b'cidg'] = bytes(b[o:o + l])
            elif b'cidg' in r and not (opts.get('reorder') and cjk):
                cs, o, l = r[b'cidg']; tabs[b'cidg'] = bytes(b[o:o + l])  # 字形号没变，原 cidg 仍有效
            if opts.get('weightmark') and b'OS/2' in tabs:
                w = weight_of(names[idxs.index(i)], i, len(offs))
                if w:
                    os2 = bytearray(tabs[b'OS/2']); os2[4:6] = struct.pack('>H', w); tabs[b'OS/2'] = bytes(os2)
            face_tabs[i] = (bytes(b[offs[i]:offs[i] + 4]), tabs)
        info['cidg'] = {k: v[1] for k, v in cidgs.items()}
        log.append(info)
        f.close(); del f; raw = None; gc.collect()
    report('写出', 0, 0, True)
    del b; gc.collect()
    out = write_fonts([face_tabs[i] for i in range(len(offs))], ttc)
    face_tabs = None; gc.collect()
    open(dst, 'wb').write(out)
    return dict(size=len(out), sha256=hashlib.sha256(out).hexdigest(), groups=log, seconds=round(time.time() - t0, 1))


# ───────── 预览：只处理几个字，给网页画对比 ─────────
_pv = {}; _pc = {}
def _svg(polys):
    out = []
    for p in polys:
        if len(p) < 3: continue
        out.append('M' + 'L'.join('%.1f %.1f' % (x / SC, y / SC) for x, y in p) + 'Z')
    return ''.join(out)
def preview(src, idx, text, scale=1.0, weight=0.0, scope='all', latin=None, lsize=1.0, ldy=0.0):
    """只算要显示的字；轮廓从原始字体快照取，缩放交给 SVG 变换，粗细结果按字缓存。"""
    key = (src, idx)
    if key not in _pv:
        _pv.clear(); _pc.clear(); _pv[key] = TTFont(src, fontNumber=idx, lazy=True)
    f = _pv[key]; gs = f.getGlyphSet(); cm = f.getBestCmap() or {}; hm = f['hmtx']
    upem = f['head'].unitsPerEm; asc = f['hhea'].ascent; desc = f['hhea'].descent
    s = float(scale); dy = round((asc + desc) / 2 * (1 - s))
    weight = float(weight)
    W = Weight(upem, weight) if (weight and pyclipper is not None) else None
    rows = [dict(width=0, parts=[]), dict(width=0, parts=[])]
    xs = [0, 0]
    ls = None
    if latin:
        w0 = weight_of(f['name'].getDebugName(4) or '', idx, 0) or (f['OS/2'].usWeightClass if 'OS/2' in f else 400)
        ls = latin_src(latin, w0)
    lkey = (latin, float(lsize), float(ldy))
    for ch in text:
        n = cm.get(ord(ch))
        if n is None: xs[0] += upem // 3; xs[1] += upem // 3 * s; continue
        adv = hm[n][0]
        if ('o', n) not in _pc:
            fp = FP(gs); gs[n].draw(fp); _pc[('o', n)] = _svg(fp.polys); _pc[('p', n)] = fp.polys
        d0 = _pc[('o', n)]; d1 = d0; adv1 = adv; base = ('p', n)
        if ls is not None and ord(ch) in LATIN:
            lk = ('l', ord(ch)) + lkey
            if lk not in _pc:
                fp = FP(); a1 = latin_pen_draw(ls, ord(ch), upem, float(lsize), float(ldy) * upem / 1000.0, fp)
                _pc[lk] = (fp.polys, a1)
            if _pc[lk][1] is not None:
                base = lk; d1 = _svg(_pc[lk][0]); adv1 = _pc[lk][1]
        polys1 = _pc[base][0] if base[0] == 'l' else _pc[base]
        if W is not None and polys1 and not (scope == 'latin' and ord(ch) >= 0x2E80):
            wk = ('w', base, weight)
            if wk not in _pc:
                try:
                    r = W.glyph(polys1); _pc[wk] = _svg(r) if r else d1
                except Exception: _pc[wk] = d1
            d1 = _pc[wk]
        if d0: rows[0]['parts'].append((d0, xs[0], 1.0, 0))
        if d1: rows[1]['parts'].append((d1, xs[1], s, dy))
        xs[0] += adv; xs[1] += adv1 * s
    rows[0]['width'] = xs[0]; rows[1]['width'] = xs[1]
    return dict(upem=upem, ascent=asc, descent=desc, rows=rows)
