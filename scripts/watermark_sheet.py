#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
图片水印复核辅助（通用版）：
  1) 生成四角拼图与每篇文章配图总览
  2) 颜色/区域无关的水印候选：识别四角+底边中带的高饱和色块，
     统计全站最常见的水印签名作为“本站水印”，与之不一致的标为他站水印候选
用法: python3 scripts/watermark_sheet.py --in output/wm --out output
输出: shots/_wm_*.jpg, watermark_candidates.json, watermark_findings.json
"""
import os, json, argparse, warnings, colorsys
warnings.filterwarnings("ignore", category=DeprecationWarning)
from PIL import Image, ImageDraw, ImageFont

ap = argparse.ArgumentParser()
ap.add_argument('--in', dest='inp', default='output/wm')
ap.add_argument('--out', dest='out', default='output')
ap.add_argument('--font', default=None)
a = ap.parse_args()

idx_path = os.path.join(a.inp, 'index.json')
data = json.load(open(idx_path, encoding='utf-8'))
SHOTS = os.path.join(a.out, 'shots')
os.makedirs(SHOTS, exist_ok=True)
_cands = ([a.font] if a.font else []) + [
    '/System/Library/Fonts/Hiragino Sans GB.ttc',
    '/System/Library/Fonts/PingFang.ttc',
    'C:/Windows/Fonts/msyh.ttc',
    'C:/Windows/Fonts/simhei.ttf',
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
]
ft = None
for _p in _cands:
    try:
        if _p and os.path.exists(_p):
            ft = ImageFont.truetype(_p, 16)
            break
    except Exception:
        continue
if ft is None:
    ft = ImageFont.load_default()

REGIONS = ('tl', 'tr', 'bl', 'br', 'bc')

def region_box(w, h, which):
    if which == 'tl': return (0, 0, int(w*0.45), int(h*0.22))
    if which == 'tr': return (int(w*0.55), 0, w, int(h*0.22))
    if which == 'bl': return (0, int(h*0.78), int(w*0.45), h)
    if which == 'br': return (int(w*0.55), int(h*0.78), w, h)
    return (int(w*0.20), int(h*0.85), int(w*0.80), h)

def analyze(im):
    w, h = im.size
    out = {}
    for k in REGIONS:
        box = region_box(w, h, k)
        r = im.crop(box)
        if r.width < 8 or r.height < 8:
            continue
        r = r.resize((120, 60))
        px = list(r.getdata())
        vivid = 0; hue_sum = 0.0; sat_sum = 0.0; n = 0
        for rr, gg, bb in px:
            mx, mn = max(rr, gg, bb), min(rr, gg, bb)
            if mx < 40:
                continue
            sat = (mx - mn) / mx
            if mx > 110 and sat > 0.45:
                hh, ll, ss = colorsys.rgb_to_hls(rr/255, gg/255, bb/255)
                hue_sum += hh * 360; sat_sum += ss; vivid += 1
            n += 1
        if n and vivid / n >= 0.02:
            out[k] = {'frac': round(vivid/n, 4),
                      'hue': round(hue_sum / max(1, vivid), 1),
                      'sat': round(sat_sum / max(1, vivid), 2)}
    return out

def build_corner_sheet(which):
    tiles = []
    for rec in data:
        for f in rec.get('files', []):
            try: im = Image.open(f).convert('RGB')
            except Exception: continue
            tiles.append((f"{rec['aid'][-4:]}-{os.path.basename(f)[:2]}", im.crop(region_box(im.width, im.height, which))))
    if not tiles: return None
    TW, TH, COLS = 300, 120, 5
    rows = (len(tiles)+COLS-1)//COLS
    sheet = Image.new('RGB', (COLS*TW, rows*(TH+18)), (20,20,20))
    d = ImageDraw.Draw(sheet)
    for i,(name,im) in enumerate(tiles):
        im = im.resize((TW-6, TH-6)); x,y = (i%COLS)*TW, (i//COLS)*(TH+18)
        sheet.paste(im,(x+3,y+16)); d.text((x+4,y+1), name, fill=(255,235,59), font=ft)
    p = os.path.join(SHOTS, f'_wm_{which}.jpg'); sheet.save(p, quality=85); return p

def build_article_sheet(rec):
    tiles = []
    for f in rec.get('files', []):
        try: im = Image.open(f).convert('RGB')
        except Exception: continue
        tiles.append((os.path.basename(f)[:2], im))
    if not tiles: return None
    TW, COLS = 320, 4; row_h, rows = [], []
    for i in range(0, len(tiles), COLS):
        chunk = tiles[i:i+COLS]
        hmax = max(int(im.height*TW/im.width) for _, im in chunk)
        rows.append(chunk); row_h.append(min(hmax,700)+24)
    sheet = Image.new('RGB', (COLS*TW, sum(row_h)), (20,20,20)); d = ImageDraw.Draw(sheet); y = 0
    for ri, chunk in enumerate(rows):
        x = 0
        for name, im in chunk:
            th = min(max(60, int(im.height*TW/im.width)), 700)
            sheet.paste(im.resize((TW,th)), (x, y+22)); d.text((x+6,y+2), name, fill=(255,235,59), font=ft); x += TW
        y += row_h[ri]
    p = os.path.join(SHOTS, f'_wm_{rec["aid"]}.jpg'); sheet.save(p, quality=82); return p

for which in REGIONS:
    build_corner_sheet(which)

records = []
for rec in data:
    build_article_sheet(rec)
    for f in rec.get('files', []):
        try: im = Image.open(f).convert('RGB')
        except Exception: continue
        records.append({'url': rec['url'], 'image': os.path.basename(f), 'file': f, 'regions': analyze(im)})

sig_count = {}
for r in records:
    for k, v in r['regions'].items():
        key = (k, v['hue'])
        sig_count[key] = sig_count.get(key, 0) + 1
site_sig = None
if sig_count and records:
    key, cnt = max(sig_count.items(), key=lambda x: x[1])
    if cnt >= max(3, int(len(records)*0.2)):
        site_sig = key

candidates = []
findings = []
site_hue = site_sig[1] if site_sig else None

by_art = {}
for r in records:
    by_art.setdefault(r['url'], []).append(r)

def hue_dist(a, b):
    return abs(((a - b + 180) % 360) - 180)

for url, imgs in by_art.items():
    cnt = {}
    for r in imgs:
        for k, v in r['regions'].items():
            cnt[(k, round(v['hue'] / 10) * 10)] = cnt.get((k, round(v['hue'] / 10) * 10), 0) + 1
    total = len(imgs)
    sig = None
    if cnt:
        sig, hits = max(cnt.items(), key=lambda x: x[1])
        if hits < max(2, total * 0.5):
            sig = None
    rec = {'url': url, 'total': total, 'other': 0, 'site': 0, 'none': 0, 'images': [], 'signature': list(sig) if sig else None}
    if sig is None:
        rec['none'] = total
        rec['verdict'] = '正常（无水印/未检出）'
    elif site_hue is not None and hue_dist(sig[1], site_hue) <= 25:
        rec['site'] = total
        rec['verdict'] = '正常（本站水印）'
    else:
        for r in imgs:
            hit = [(k, v) for k, v in r['regions'].items() if hue_dist(v['hue'], sig[1]) <= 20]
            if hit:
                rec['other'] += 1
                rec['images'].append({'image': r['image'], 'file': r['file'], 'regions': [k for k, _ in hit]})
                candidates.append({'article': url, 'image': r['image'], 'file': r['file'],
                                   'regions': {k: v for k, v in hit}, 'signature': list(sig)})
        rec['verdict'] = '待复核（疑似他站水印）' if rec['other'] else '正常（无水印/未检出）'
    findings.append(rec)

json.dump({'total_images': len(records), 'site_signature': list(site_sig) if site_sig else None,
           'candidates': candidates}, open(os.path.join(a.out, 'watermark_candidates.json'), 'w', encoding='utf-8'),
          ensure_ascii=False, indent=2)
json.dump(findings, open(os.path.join(a.out, 'watermark_findings.json'), 'w', encoding='utf-8'),
          ensure_ascii=False, indent=2)
print('图片 %d 张；本站水印签名 %s；他站水印候选 %d 张；涉及文章 %d 篇' % (
    len(records), site_sig, len(candidates), sum(1 for f in findings if f['other'])))
