#!/usr/bin/env node
/**
 * 补图脚本：为「异常 / 待复核」但缺失截图的结果条目补全屏截图 + 红框坐标
 * 用法: node scripts/patch_shots.js --config config.json --input output/result.json
 * 说明：按巡检项类型定位页面元素（剧集卡片/选集/播放器/标签/排序栏/悬浮入口等），
 *       截全屏图并回写 item.shot / item.box，之后由 report.py 统一加红框与标注。
 */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i > -1 && argv[i + 1] ? argv[i + 1] : d; };
const CFG = JSON.parse(fs.readFileSync(argOf('--config', 'config.json'), 'utf8'));
const INPUT = argOf('--input', path.join(CFG.outDir || 'output', 'result.json'));
const OUT = CFG.outDir || 'output';
const SHOTS = path.join(OUT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const B = String(CFG.site).replace(/\/$/, '');

const data = JSON.parse(fs.readFileSync(INPUT, 'utf8'));
const targets = data.items.filter(it => (it.result === '异常' || it.result === '待复核') && (!it.shot || !fs.existsSync(it.shot)));
if (!targets.length) { console.log('无需补图'); process.exit(0); }

// 巡检项 → 页面内定位策略（返回 rect 或 null）
const STRATEGY = [
  [/追剧/, (it) => ({ find: /加入追剧|追剧/ })],
  [/续播/, (it) => ({ sel: 'video' })], // 播放器
  [/标签/, (it) => ({ sel: 'a[href*="/tag/"], [class*=tag]' })],
  [/登录/, (it) => ({ text: '登录' })],
  [/APP 下载/, (it) => ({ sel: '.shortcut-item' })],
  [/观看记录/, (it) => ({ sel: '.shortcut-item' })],
  [/封面水印/, (it) => ({ img: true })],
  [/封面重复|封面/, (it) => ({ sel: 'article img' })],
  [/排序生效|更新时间倒序|标题一致|分类内容/, (it) => ({ text: '追剧最多' })],
  [/slug/, (it) => ({ sel: 'a[href^="/tag/"]' })],
  [/未成年|擦边/, (it) => ({ sel: 'article' })],
  [/资讯页|心愿榜|全部标签/, (it) => ({ sel: 'main h1, main h2, li' })],
  [/覆盖度|列表/, (it) => ({ sel: 'article' })],
  [/播放|集数|选集/, (it) => ({ sel: 'video' })]
];

function urlOf(it) {
  const desc = String(it.desc);
  // 1) 描述里以「/path 状态」开头的（栏目页/接口类结论）
  const pm = desc.match(/^\s*(\/[\w\-/]*)\s+状态/);
  if (pm && pm[1] !== '/') return B + pm[1];
  // 2) 描述里的 url：只接受本站域名，外域（媒体分片等）回落到首页
  const m = desc.match(/https?:\/\/[^\s；，]+/);
  if (m) {
    const host = (m[0].match(/^https?:\/\/([^/]+)/) || [])[1] || '';
    const self = B.replace(/^https?:\/\//, '');
    if (host === self || host.endsWith('.' + self.replace(/^www\./, ''))) return m[0];
  }
  if (/资源加载失败|稳定/.test(it.item)) return B + '/';
  if (/播放|续播|集号|连播/.test(it.item)) return B + '/';
  if (/分类页|排序|标签|封面|列表|slug/.test(it.module)) return B + ((CFG.routes && CFG.routes.browse) || '/browse');
  return B + '/';
}

(async () => {
  const browser = await puppeteer.launch({
    executablePath: CFG.chrome || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: 'new',
    args: [...(CFG.proxy ? ['--proxy-server=' + CFG.proxy] : []), '--no-sandbox', '--disable-dev-shm-usage', '--mute-audio', '--autoplay-policy=no-user-gesture-required'],
    defaultViewport: CFG.viewport || { width: 1440, height: 900 }
  });
  const page = await browser.newPage();
  await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36');
  let done = 0;

  for (const it of targets) {
    const url = urlOf(it);
    const strategy = (STRATEGY.find(([re]) => re.test(it.item)) || [null, null])[1];
    try {
      await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
      await sleep(2500);
      // 逐段滚动触发懒加载
      await page.evaluate(async () => {
        for (let y = 0; y < document.documentElement.scrollHeight; y += 700) { window.scrollTo(0, y); await new Promise(r => setTimeout(r, 110)); }
      });
      await sleep(1800);
      let rect = null;
      if (strategy) {
        const cfg = strategy(it);
        const find = () => page.evaluate((cfg) => {
          const vis = e => { const r = e.getBoundingClientRect(); return r.width > 4 && r.height > 4 && getComputedStyle(e).display !== 'none' && getComputedStyle(e).visibility !== 'hidden'; };
          let el = null;
          if (cfg.sel) el = [...document.querySelectorAll(cfg.sel)].find(vis) || null;
          else if (cfg.text) el = [...document.querySelectorAll('a,button,span,div,li')].find(e => vis(e) && (e.textContent || '').trim() === cfg.text) || null;
          else if (cfg.img) {
            const main = document.querySelector('main') || document.body;
            el = [...main.querySelectorAll('img')].filter(vis).sort((a, b) => b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height)[0] || null;
          }
          if (!el) { const v = document.querySelector('video'); if (v && vis(v)) el = v; }
          if (!el) return null;
          el.scrollIntoView({ block: 'center' });
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, w: r.width, h: r.height };
        }, cfg);
        rect = await find();
        await sleep(500);
        rect = await page.evaluate(() => {
          const el = document.querySelector('[data-qa-shot]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, w: r.width, h: r.height };
        });
        if (!rect) rect = await find(); // 回退：再次定位并取坐标
      }
      const clamp = r => {
        if (!r) return null;
        const vw = page.viewport().width, vh = page.viewport().height;
        const x = Math.max(0, Math.min(vw - 2, Math.round(r.x))), y = Math.max(0, Math.min(vh - 2, Math.round(r.y)));
        return { x, y, w: Math.max(0, Math.min(vw - x, Math.round(r.w))), h: Math.max(0, Math.min(vh - y, Math.round(r.h))) };
      };
      const p = path.join(SHOTS, 'fix_' + String(it.no).padStart(3, '0') + '.png');
      await page.screenshot({ path: p });
      it.shot = p;
      // 无可框选元素时，框出主内容区域（全局类结论）
      it.box = clamp(rect) || { x: 40, y: 80, w: 1360, h: 640 };
      done++;
      console.log('补图', it.no, it.item, '->', url.replace(B, ''), it.box ? 'box' : 'full');
    } catch (e) {
      console.log('补图失败', it.no, it.item, String(e.message).slice(0, 60));
    }
  }
  fs.writeFileSync(INPUT, JSON.stringify(data, null, 2));
  console.log('补图完成：' + done + '/' + targets.length);
  await browser.close();
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
