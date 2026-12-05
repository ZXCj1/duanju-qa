#!/usr/bin/env node
/**
 * 短剧封面/剧照水印取证：逐部剧元素截图（封面 + 剧照），供人工/机检水印归属
 * 用法:
 *   node scripts/watermark_shots.js --config config.json --urls output/wm_urls.json --out output
 *   node scripts/watermark_shots.js --urls url_list.json --out output
 * 输出: <out>/wm/<dramaId>/NN.png + <out>/wm/index.json
 */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i > -1 ? argv[i + 1] : d; };
const CFG = (() => {
  const p = arg('config', 'config.json');
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return {}; }
})();
const OUT = arg('out', CFG.outDir || 'output');
const WM = path.join(OUT, 'wm');
const CHROME = CFG.chrome || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PROXY = CFG.proxy || '';
const MAX_IMGS = parseInt(arg('max', '3'), 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));

let urls = [];
const urlsFile = arg('urls', '');
if (urlsFile && fs.existsSync(urlsFile)) urls = JSON.parse(fs.readFileSync(urlsFile, 'utf8'));
else {
  const input = arg('input', path.join(OUT, 'result.json'));
  const data = JSON.parse(fs.readFileSync(input, 'utf8'));
  const seen = new Set();
  data.items.forEach(it => {
    const m = String(it.desc).match(/https?:\/\/[^/\s；，]+\/drama\/[^/\s；，?#]+/);
    if (m && !seen.has(m[0])) { seen.add(m[0]); urls.push(m[0]); }
  });
}

async function closePopups(pg) {
  for (let i = 0; i < 8; i++) {
    const st = await pg.evaluate((closeSel) => {
      const vis = e => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 30 && r.height > 30 && s.display !== 'none' && +s.opacity > 0.05; };
      const layer = [...document.querySelectorAll('body *')].filter(e => {
        const s = getComputedStyle(e), r = e.getBoundingClientRect();
        if (s.position !== 'fixed' && s.position !== 'absolute') return false;
        if (+s.zIndex < 10 || !vis(e)) return false;
        return r.width * r.height > innerWidth * innerHeight * 0.06;
      }).sort((a, b) => b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height)[0];
      if (!layer) return { done: true };
      const btn = [...layer.querySelectorAll('button,[role=button],span,i,' + closeSel)].find(e => {
        const t = (e.textContent || '').trim();
        return /^(关闭|×|✕|X|我知道了|跳过)$/.test(t) || /close|cross/i.test((e.className || '') + ' ' + (e.getAttribute('aria-label') || ''));
      });
      if (!btn) return { done: true };
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, (CFG.selectors && CFG.selectors.popupClose) || '[class*=close]');
    if (st.done) return;
    await pg.mouse.click(st.x, st.y).catch(() => { });
    await sleep(700);
  }
}

const dramaId = u => (u.match(/\/drama\/([^/?#]+)/) || [])[1] || u.replace(/[^a-zA-Z0-9]/g, '').slice(-12);

(async () => {
  fs.mkdirSync(WM, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: [...(PROXY ? ['--proxy-server=' + PROXY] : []), '--no-sandbox', '--disable-dev-shm-usage', '--mute-audio']
  });
  const index = [];
  for (const u of urls) {
    const aid = dramaId(u);
    const dir = path.join(WM, aid);
    fs.mkdirSync(dir, { recursive: true });
    const pg = await browser.newPage();
    await pg.setViewport(CFG.viewport || { width: 1440, height: 900 });
    try {
      const UAS = [
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36'
      ];
      let loaded = false;
      for (let attempt = 0; attempt < UAS.length && !loaded; attempt++) {
        try {
          await pg.setUserAgent(UAS[attempt]);
          await pg.goto(u, { waitUntil: 'domcontentloaded', timeout: 60000 });
          loaded = true;
        } catch (e) {
          console.log('RETRY', attempt + 1, u, String(e.message).slice(0, 60));
          await sleep(1500 + attempt * 2000);
        }
      }
      if (!loaded) throw new Error('navigation failed after retries');
      await sleep(2200);
      await closePopups(pg);
      await pg.evaluate(async () => {
        for (let y = 0; y < document.documentElement.scrollHeight; y += 700) {
          window.scrollTo(0, y);
          await new Promise(r => setTimeout(r, 120));
        }
        window.scrollTo(0, 0);
      });
      await sleep(1800);
      // 标记：详情主体内、面积足够大的封面/剧照（排除 banner、图标、推荐位小图）
      const n = await pg.evaluate((max) => {
        const host = document.querySelector('main') || document.body;
        const cands = [...host.querySelectorAll('img')].map(img => {
          const r = img.getBoundingClientRect();
          return { img, r };
        }).filter(x => x.r.width >= 100 && x.r.height >= 130)
          .sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height);
        const seen = new Set();
        let idx = 0;
        for (const c of cands) {
          const key = (c.img.currentSrc || c.img.src || '').slice(0, 80) + ':' + Math.round(c.r.width) + 'x' + Math.round(c.r.height);
          if (seen.has(key)) continue;
          seen.add(key);
          c.img.setAttribute('data-qa-wm', String(++idx));
          if (idx >= max) break;
        }
        return idx;
      }, MAX_IMGS);
      // 隐藏吸顶/悬浮元素，避免混入截图
      await pg.evaluate(() => {
        window.__wmHidden = [];
        document.querySelectorAll('body *').forEach(el => {
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          if ((cs.position === 'fixed' || cs.position === 'sticky') && r.height > 10) {
            window.__wmHidden.push([el, el.style.visibility]);
            el.style.visibility = 'hidden';
          }
        });
      });
      const files = [];
      for (let i = 1; i <= n; i++) {
        const el = await pg.$('img[data-qa-wm="' + i + '"]');
        if (!el) continue;
        await pg.evaluate(i => { const e = document.querySelector('img[data-qa-wm="' + i + '"]'); if (e) e.scrollIntoView({ block: 'center' }); }, i);
        await sleep(400);
        const f = path.join(dir, (i < 10 ? '0' + i : i) + '.png');
        try { await el.screenshot({ path: f }); files.push(f); } catch (e) { }
      }
      index.push({ url: u, aid, n: files.length, files });
      console.log(aid, 'covers', n, 'captured', files.length);
    } catch (e) {
      console.log('ERR', u, String(e.message).slice(0, 80));
    }
    await pg.close();
    fs.writeFileSync(path.join(WM, 'index.json'), JSON.stringify(index, null, 2));
  }
  await browser.close();
  console.log('watermark shots done:', index.length, 'dramas ->', WM);
})();
