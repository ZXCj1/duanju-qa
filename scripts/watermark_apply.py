# -*- coding: utf-8 -*-
"""把 watermark_findings.json 合并进 result.json：每部剧详情插入「封面水印」行"""
import json, re, sys, collections

res_path, wm_out = sys.argv[1], sys.argv[2]
d = json.load(open(res_path, encoding='utf-8'))
site_sig = None
try:
    site_sig = json.load(open(wm_out + '/watermark_candidates.json', encoding='utf-8')).get('site_signature')
except Exception:
    pass
findings = {}
try:
    for f in json.load(open(wm_out + '/watermark_findings.json', encoding='utf-8')):
        findings[f['url'].rstrip('/')] = f
except Exception as e:
    print('no findings', e); raise SystemExit

items = d['items']
out = []
i = 0
inserted = 0
while i < len(items):
    it = items[i]
    if it['item'] == '详情页打不开':
        j = i + 1
        while j < len(items) and items[j]['item'] != '详情页打不开':
            j += 1
        block = items[i:j]
        out.extend(block)
        m = re.search(r'https?://[^\s；]+', it['desc'])
        url = m.group(0).rstrip('/') if m else ''
        f = findings.get(url)
        if f:
            if f['other']:
                nums = [x['image'].replace('.png', '') for x in f['images']]
                if site_sig:
                    res = '待复核'
                    desc = '封面/剧照 %d 张，检出疑似他站水印 %d 张（第 %s 张）；本站水印签名 %s，候选签名 %s；截图 output/wm/%s/' % (
                        f['total'], f['other'], '、'.join(nums[:8]), site_sig, f.get('signature'), url.rstrip('/').split('/')[-1])
                    fix = '人工确认水印归属；确为他站则更换封面。'
                else:
                    res = '待复核'
                    desc = '封面/剧照 %d 张，边角检出高饱和水印色块（第 %s 张，供人工看图）；未建立本站水印签名，机检不足以判定他站；截图 output/wm/%s/' % (
                        f['total'], '、'.join(nums[:8]), url.rstrip('/').split('/')[-1])
                    fix = '人工看图确认水印归属（本站/姊妹站域名属本站水印，判正常）。'
            elif f.get('site'):
                res = '正常'; desc = '封面/剧照 %d 张，均为本站水印' % f['total']; fix = ''
            else:
                res = '正常'; desc = '封面/剧照 %d 张，未检出边角水印（机检提示，需人工看图）' % f['total']; fix = ''
            out.append({'no': 0, 'module': '详情页巡检', 'sub': '内容一致性', 'item': '封面水印',
                        'std': '封面/剧照不得出现他站水印（本站水印允许）', 'pri': 'P2', 'result': res,
                        'desc': desc, 'shot': it.get('shot'), 'box': None, 'fix': fix})
            inserted += 1
        i = j
        continue
    out.append(it)
    i += 1

for n, x in enumerate(out, 1):
    x['no'] = n
d['items'] = out
json.dump(d, open(res_path, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
print('inserted', inserted, collections.Counter(x['result'] for x in out))
