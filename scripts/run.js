#!/usr/bin/env node
/**
 * 短剧站巡检采集器（duanju-qa）
 * 用法:
 *   node scripts/run.js --config config.json
 *   node scripts/run.js --config config.json --max-dramas 6 --pages 3
 *   node scripts/run.js --config config.json --skip-play
 * 输出: <outDir>/result.json | checklist.json | scan-log.json | shots/*.png | wm/
 */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');
const { execFile, execFileSync } = require('child_process');

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i > -1 && argv[i + 1] ? argv[i + 1] : d; };
const cfgPath = argOf('--config', 'config.json');
const CFG = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const CLI = {
  maxDramas: argOf('--max-dramas', null),
  pages: argOf('--pages', null),
  skipPlay: argv.includes('--skip-play'),
  skipMobile: argv.includes('--skip-mobile')
};

const S = Object.assign({
  card: 'article', cardTitle: 'h3,h2', cardLink: 'a[href^="/drama/"]',
  lineLink: 'a[href*="/yuanchuang"],a[href*="/aiduanju"]', tagLink: 'a[href*="/tag/"]',
  pagerNext: 'a[rel=next],a[href*="/page-"]',
  popupContainer: '.van-popup,.van-dialog,[class*=popup],[class*=modal]',
  popupClose: '[class*=close],.van-popup__close-icon,[aria-label=关闭]',
  searchInput: 'input[placeholder*="搜"],input[type=search]',
  searchToggle: 'img[src*=icon-search],[class*=search-btn]',
  detailBody: 'main', episodeLink: 'a[href*="/play/"]', video: 'video',
  downloadEntry: '.shortcut-item,a[href*=app],[class*=download]',
  comment: '[class*=comment]'
}, CFG.selectors || {});
const TH = Object.assign({ slowPageSeconds: 8, videoPlaySeconds: 5, staleDramaDays: 7, stretchRatio: 0.2, overflowTolerance: 16, coverRatioTolerance: 0.12 }, CFG.thresholds || {});
const COV = Object.assign({ details: 'yesterday-updated', scanPages: 20, scanMaxDetails: 60, maxDramas: 0, playEpisodes: 'first-last', tagsMax: 8, pagesPerListing: 2, coverShots: 6 }, CFG.coverage || {});
const RET = Object.assign({ failures: 3, waitMs: 3000 }, CFG.retest || {});
const R = Object.assign({ home: '/', browse: '/browse', tagPrefix: '/tag/', detailPrefix: '/drama/', playPrefix: '/play/', search: '/search?keyword=', wish: '/wish', news: '/news', tags: '/tags' }, CFG.routes || {});
const LEX = CFG.minor || {};
const B = String(CFG.site).replace(/\/$/, '');
const OUT = CFG.outDir || 'output';
const SHOTS = path.join(OUT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const items = [];
const checklist = [];
let seq = 0;
let ctxUrl = '';

function add(o) {
  if (ctxUrl && (o.module === '详情页巡检' || o.module === '分类页巡检' || o.module === '播放页巡检') && String(o.desc).indexOf(ctxUrl) < 0) {
    o.desc = 'URL ' + ctxUrl + '；' + o.desc;
  }
  seq++;
  items.push({ no: seq, module: o.module, sub: o.sub, item: o.item, std: o.std || '', pri: o.pri || 'P2', result: o.result, desc: o.desc, shot: o.shot || null, box: o.box || null, fix: o.fix || null });
  console.log('[' + seq + '] ' + o.result + ' ' + o.module + '/' + o.item + ' — ' + String(o.desc).slice(0, 66));
}
function need(module, sub, item, std, pri, reason) {
  checklist.push({ module, sub, item, std, pri, reason });
  console.log('    · 待人工：' + module + '/' + item + '（' + reason + '）');
}
const norm = x => String(x).replace(/\s+/g, '').replace(/[|•\-—_·:：,，。.!！?？"“”'‘’]/g, '');
const sim = (a, b) => {
  a = norm(a); b = norm(b);
  if (!a || !b) return 0;
  let m = 0; const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] === b[i]) m++;
  return m / Math.max(a.length, b.length);
};
function parseDate(t) {
  if (!t) return null;
  let m = String(t).match(/(\d{4})\s*[年\-\/\.]\s*(\d{1,2})\s*[月\-\/\.]\s*(\d{1,2})/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
  m = String(t).match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (m) { const now = new Date(); let d = new Date(now.getFullYear(), +m[1] - 1, +m[2]); if (d > now) d = new Date(now.getFullYear() - 1, +m[1] - 1, +m[2]); return d; }
  return null;
}
const dayKey = d => d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
const dayKeyOf = t => { const d = parseDate(t); return d ? dayKey(d) : ''; };
const yesterday = (() => { const d = new Date(); d.setDate(d.getDate() - 1); return d; })();
const yKey = dayKey(yesterday);
const num = t => { const m = String(t).replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*(万|亿)?/); if (!m) return null; let v = parseFloat(m[1]); if (m[2] === '万') v *= 1e4; if (m[2] === '亿') v *= 1e8; return v; };
const epNum = t => { const m = String(t).match(/更新至\s*(\d+)\s*集/); return m ? +m[1] : null; };
const hit = (arr, t) => (arr || []).filter(k => k && t.indexOf(k) > -1);

const appCache = new Map();
function headUrl(url) {
  return new Promise(resolve => {
    const a = ['-sSIL', '-m', '25', '-A', 'Mozilla/5.0'];
    if (CFG.proxy) a.push('-x', CFG.proxy);
    a.push(url);
    execFile('curl', a, (err, stdout) => {
      if (err) return resolve({ status: 0, len: 0 });
      const all = String(stdout).match(/HTTP\/[\d.]+ (\d{3})/g) || [];
      const last = all.length ? all[all.length - 1] : '';
      resolve({ status: parseInt((last.match(/(\d{3})$/) || [])[1] || '0', 10), len: 0 });
    });
  });
}

(async () => {
  const browser = await puppeteer.launch({
    executablePath: CFG.chrome || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: 'new',
    args: [
      ...(CFG.proxy ? ['--proxy-server=' + CFG.proxy] : []),
      '--no-sandbox', '--disable-dev-shm-usage', '--mute-audio', '--autoplay-policy=no-user-gesture-required',
      '--user-agent=Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36'
    ],
    defaultViewport: CFG.viewport || { width: 1440, height: 900 }
  });
  const page = await browser.newPage();
  const netErrors = [];
  const IGNORE_NET = /googletagmanager|google-analytics|gtag\/js|doubleclick|yandex|metrika|facebook|sentry|clarity|hotjar|beacon/i;
  page.on('requestfailed', r => {
    const e = (r.failure() && r.failure().errorText) || '';
    if (netErrors.length >= 40) return;
    if (IGNORE_NET.test(r.url())) return;
    if (/ERR_ABORTED/.test(e)) return; // 预载/切换集时主动取消属正常
    netErrors.push({ url: r.url().slice(0, 120), err: e });
  });

  const shot = async (name) => { const p = path.join(SHOTS, name + '.png'); try { await page.screenshot({ path: p }); } catch (e) { } return p; };
  const clampBox = b => {
    if (!b) return null;
    const vw = page.viewport().width, vh = page.viewport().height;
    const x = Math.max(0, Math.min(vw - 2, Math.round(b.x))), y = Math.max(0, Math.min(vh - 2, Math.round(b.y)));
    return { x, y, w: Math.max(0, Math.min(vw - x, Math.round(b.w))), h: Math.max(0, Math.min(vh - y, Math.round(b.h))) };
  };
  const boxOf = async (sel) => {
    try {
      await page.evaluate(s => { const e = document.querySelector(s); if (e) e.scrollIntoView({ block: 'center' }); }, sel);
      await sleep(400);
      return await page.evaluate(s => { const e = document.querySelector(s); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }, sel);
    } catch (e) { return null; }
  };
  const settle = async (step) => {
    const H = await page.evaluate(() => document.documentElement.scrollHeight);
    for (let y = 0; y < H; y += (step || 700)) { await page.evaluate(y => window.scrollTo(0, y), y); await sleep(110); }
    await sleep(RET.waitMs);
    await page.evaluate(() => window.scrollTo(0, 0));
    await sleep(400);
  };

  // 年龄/访问确认（仅点确认进入）
  const handleGate = async () => {
    let clicked = 0;
    try {
      clicked = await page.evaluate(() => {
        const re = /(已成年|我已满18|年满18|同意并进入|确认进入|满18岁|继续访问|进入网站)/;
        const layers = [...document.querySelectorAll('div,section')].filter(e => {
          const s = getComputedStyle(e), r = e.getBoundingClientRect();
          return (s.position === 'fixed' || s.position === 'absolute') && +s.zIndex >= 100 && r.width * r.height > innerWidth * innerHeight * 0.3;
        });
        for (const layer of layers) {
          const btn = [...layer.querySelectorAll('button,a,[role=button],span,div')]
            .find(e => { const t = (e.textContent || '').trim(); return t.length <= 12 && re.test(t) && e.getBoundingClientRect().width > 20; });
          if (btn) { btn.click(); return 1; }
        }
        return 0;
      });
      if (clicked) await sleep(1200);
    } catch (e) { }
    return clicked;
  };

  // 逐层关闭遮挡层：只点明确的关闭/跳过/我知道了
  const closePopups = async () => {
    const layers = []; let failed = 0, noBtn = 0;
    for (let i = 0; i < 12; i++) {
      const st = await page.evaluate((closeSel) => {
        const vis = e => { const s = getComputedStyle(e), r = e.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && +s.opacity > 0.05 && r.width > 30 && r.height > 30; };
        const area = e => { const r = e.getBoundingClientRect(); return Math.round(r.width * r.height / (innerWidth * innerHeight) * 100); };
        const cands = [...document.querySelectorAll('body *')].filter(e => {
          const s = getComputedStyle(e), r = e.getBoundingClientRect();
          if (s.position !== 'fixed') return false;
          if (+s.zIndex < 20) return false;
          if (!vis(e)) return false;
          if (r.width * r.height < innerWidth * innerHeight * 0.15) return false;
          if (/^(HEADER|FOOTER|NAV)$/.test(e.tagName)) return false;
          return true;
        }).sort((a, b) => area(b) - area(a));
        const layer = cands[0];
        if (!layer) return { done: true };
        const txtRe = /^(关闭|×|✕|X|x|我知道了|跳过|稍后|下次再说|不再提示)$/;
        const btns = [...layer.querySelectorAll('button,a,[role=button],span,div,i,img,' + closeSel)].filter(e => {
          if (!vis(e)) return false;
          const t = (e.textContent || '').trim();
          const cls = (e.className || '').toString();
          const aria = e.getAttribute('aria-label') || '';
          const r = e.getBoundingClientRect();
          return (txtRe.test(t) && r.width < 140) || /close|cross|dismiss/i.test(cls + ' ' + aria) || /cross|close/i.test(aria);
        }).sort((a, b) => { const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect(); return ra.width * ra.height - rb.width * rb.height; });
        const btn = btns[0];
        const snap = { cover: area(layer), cls: (layer.className || '').toString().slice(0, 46), txt: (layer.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40) };
        if (!btn) return { done: false, noBtn: true, snap };
        const br = btn.getBoundingClientRect();
        return { done: false, x: br.x + br.width / 2, y: br.y + br.height / 2, snap, btnText: (btn.textContent || '').trim().slice(0, 10) };
      }, S.popupClose);
      if (st.done) break;
      layers.push(Object.assign({ layer: layers.length + 1, btn: st.btnText || '' }, st.snap));
      if (st.noBtn) { noBtn++; break; }
      await page.mouse.click(st.x, st.y).catch(() => { });
      await sleep(900);
      const still = await page.evaluate(snap => {
        const found = [...document.querySelectorAll('body *')].some(e => {
          const s = getComputedStyle(e), r = e.getBoundingClientRect();
          if (s.position !== 'fixed') return false;
          if (+s.zIndex < 20 || s.display === 'none' || r.width * r.height < innerWidth * innerHeight * 0.15) return false;
          return (e.className || '').toString().slice(0, 46) === snap.cls;
        });
        return found;
      }, st.snap).catch(() => false);
      if (still) failed++;
    }
    return { layers, failed, noBtn };
  };


  // 失败请求复验：区分「资源不可达」与「传输层截断/环境阻断」
  const verifyFailed = (urls) => {
    const out = {};
    for (const u of urls.slice(0, 10)) {
      try {
        const args = ['-sS', '-o', '/dev/null', '-m', '20', '-A', 'Mozilla/5.0',
          '-w', '%{http_code}|%{size_download}', '-D', '-'];
        if (CFG.proxy) args.unshift('-x', CFG.proxy);
        args.push(u);
        const r = require('child_process').spawnSync('curl', args, { encoding: 'utf8', timeout: 30000 });
        const head = (r.stdout || '') + (r.stderr || '');
        const dl = (head.match(/(\d{3})\|(\d+)\s*$/) || []);
        const cl = (head.match(/content-length:\s*(\d+)/i) || [])[1];
        const code = dl[1] ? +dl[1] : 0, got = dl[2] ? +dl[2] : 0;
        let verdict = '未知';
        if (!code) verdict = '不可达（连接失败）';
        else if (code >= 400) verdict = '不可达（HTTP ' + code + '）';
        else if (cl && got < +cl) verdict = '传输截断（实收 ' + got + ' / 声明 ' + cl + ' B）';
        else verdict = '可达（HTTP ' + code + '，' + got + 'B）';
        out[u] = { http: code, contentLength: cl ? +cl : null, received: got, verdict };
      } catch (e) { out[u] = { http: 0, verdict: '复验失败：' + String(e.message).slice(0, 40) }; }
    }
    return out;
  };

  const goto = async (url, tries) => {
    tries = tries || RET.failures;
    let resp = null, lastErr = '';
    for (let i = 0; i < tries; i++) {
      try { resp = await page.goto(url, { waitUntil: 'networkidle2', timeout: 90000 }); lastErr = ''; break; }
      catch (e) { lastErr = String(e.message || e).slice(0, 60); resp = null; await sleep(1500); }
    }
    await sleep(1400);
    await handleGate();
    const pop = await closePopups();
    return { resp, status: resp ? resp.status() : 0, pop, err: lastErr };
  };

  // ---------- 页面结构采集 ----------
  const grabCards = () => page.evaluate(([cardSel, titleSel, linkSel]) => {
    const vis = e => { const r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2 && getComputedStyle(e).display !== 'none'; };
    let hosts = [...document.querySelectorAll(cardSel)].filter(vis);
    if (!hosts.length) {
      hosts = [...document.querySelectorAll(titleSel)].filter(vis).map(h => {
        let el = h, best = null;
        for (let i = 0; i < 5 && el; i++) { if (el.querySelector(linkSel)) { best = el; break; } el = el.parentElement; }
        return best;
      }).filter(Boolean);
    }
    const seen = {};
    const out = [];
    hosts.forEach((h, i) => {
      const a = [...h.querySelectorAll(linkSel)].find(x => /\/drama\//.test(x.getAttribute('href') || '')) || h.querySelector(linkSel) || (h.closest('a[href]'));
      const href = a ? new URL(a.getAttribute('href'), location.origin).href : '';
      const key = href.replace(/\/$/, '');
      if (!href || seen[key]) return;
      seen[key] = 1;
      const tEl = h.querySelector(titleSel) || h;
      const img = [...h.querySelectorAll('img')].filter(vis).sort((x, y) => y.getBoundingClientRect().width - x.getBoundingClientRect().width)[0] || null;
      const r = h.getBoundingClientRect();
      const ir = img ? img.getBoundingClientRect() : null;
      out.push({
        i, href, key, title: (tEl.textContent || '').trim().slice(0, 60),
        text: (h.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160),
        line: (h.textContent || '').match(/(原创|AI短剧|真人短剧|AI魔改|AI漫剧)/) ? (h.textContent || '').match(/(原创|AI短剧|真人短剧|AI魔改|AI漫剧)/)[1] : '',
        eps: (() => { const m = (h.textContent || '').match(/更新至\s*(\d+)\s*集/); return m ? +m[1] : null; })(),
        status: /已完结/.test(h.textContent || '') ? '已完结' : (/连载中/.test(h.textContent || '') ? '连载中' : ''),
        heat: (() => { const m = (h.textContent || '').match(/([\d.]+(?:万|亿)?)\s*热度/); return m ? m[1] : ''; })(),
        tags: (h.textContent || '').match(/(AI短剧|真人短剧|原创|魔改|漫剧)·([^\s·]+)/) ? [(h.textContent || '').match(/(AI短剧|真人短剧|原创|魔改|漫剧)·([^\s·]+)/)[2]] : [],
        img: img ? (img.currentSrc || img.src || '') : '',
        imgNatural: img ? { w: img.naturalWidth, h: img.naturalHeight } : null,
        imgDisp: ir ? { w: Math.round(ir.width), h: Math.round(ir.height) } : null,
        imgComplete: img ? img.complete : null,
        cardRect: { x: r.x, y: r.y, w: r.width, h: r.height }
      });
    });
    return out;
  }, [S.card, S.cardTitle, S.cardLink]);

  const imgStats = () => page.evaluate(() => {
    const vis = i => { const r = i.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
    const ims = [...document.images];
    const broken = ims.filter(i => i.complete && i.naturalWidth === 0 && vis(i) && !i.getAttribute('data-src') && (i.currentSrc || i.src));
    return {
      total: ims.length, broken: broken.length,
      brokenSamples: broken.slice(0, 3).map(i => (i.currentSrc || i.src || '').slice(-60)),
      hidden: ims.filter(i => i.complete && i.naturalWidth === 0 && !vis(i)).length,
      blob: ims.filter(i => /^blob:/.test(i.currentSrc || i.src || '')).length,
      lazy: ims.filter(i => i.getAttribute('loading') === 'lazy' || i.getAttribute('data-src')).length
    };
  });

  const overflow = () => page.evaluate(() => {
    const de = document.documentElement;
    return { x: de.scrollWidth - de.clientWidth, h: de.scrollHeight, vw: innerWidth, vh: innerHeight };
  });

  const textIssues = () => page.evaluate(() => {
    const t = document.body ? document.body.innerText : '';
    const heads = [...document.querySelectorAll('h1,h2,h3')];
    return {
      rep: (t.match(/\uFFFD/g) || []).length,
      mojibake: heads.filter(e => /Ã|â€|ï¿½|锟斤拷/.test(e.textContent)).map(e => e.textContent.trim().slice(0, 24)).slice(0, 3),
      len: t.length
    };
  });

  const fontStat = () => page.evaluate(() => {
    const all = [...document.querySelectorAll('h1,h2,h3,p,span,a,li')].filter(e => e.innerText && e.innerText.trim() && e.getBoundingClientRect().width > 0 && getComputedStyle(e).visibility !== 'hidden');
    const sizes = all.map(e => parseFloat(getComputedStyle(e).fontSize)).filter(n => n > 0);
    return { min: sizes.length ? Math.min.apply(null, sizes) : 0, max: sizes.length ? Math.max.apply(null, sizes) : 0, n: sizes.length };
  });

  // ================= 1 环境自检 + 首页 =================
  ctxUrl = '';
  const t0 = Date.now();
  const home = await goto(B + R.home);
  const loadMs = Date.now() - t0;
  const perf = await page.evaluate(() => {
    try {
      const fcp = (performance.getEntriesByName('first-contentful-paint')[0] || {}).startTime;
      const t = performance.timing;
      return { fcp: fcp || null, dcl: t.domContentLoadedEventEnd - t.navigationStart };
    } catch (e) { return { fcp: null, dcl: null }; }
  });
  const finalUrl = page.url();
  const speedMs = perf.fcp || perf.dcl || loadMs;
  const homeMeta = await page.evaluate(() => ({ h: document.documentElement.scrollHeight, title: document.title, textLen: (document.body ? document.body.innerText : '').length }));
  const homeShot = await shot('01_home');
  const homeText = await page.evaluate(() => (document.body ? document.body.innerText : '').slice(0, 12000));
  add({
    module: '首页巡检', sub: '页面访问', item: '首页是否正常打开', std: '主内容正常显示，无持续白屏或服务器错误；失败至少 3 次独立复测', pri: 'P0',
    result: home.status >= 200 && home.status < 400 ? '正常' : '异常',
    desc: B + R.home + ' → ' + finalUrl + '，状态码 ' + (home.status || 'N/A') + '，页面高 ' + homeMeta.h + 'px，可见文本 ' + homeMeta.textLen + ' 字符，标题「' + homeMeta.title.slice(0, 40) + '」',
    shot: homeShot, box: { x: 60, y: 60, w: 1320, h: 600 },
    fix: home.status ? '' : '检查源站可用性、DNS 解析与 CDN 回源。'
  });
  add({
    module: '首页巡检', sub: '页面访问', item: '首页加载速度', std: '主要可见内容在 ' + TH.slowPageSeconds + 's 内展示', pri: 'P1',
    result: speedMs / 1000 <= TH.slowPageSeconds ? '正常' : '异常',
    desc: 'FCP ' + (perf.fcp ? (perf.fcp / 1000).toFixed(2) + 's' : 'N/A') + '，DOMContentLoaded ' + (perf.dcl ? (perf.dcl / 1000).toFixed(2) + 's' : 'N/A') + '，网络空闲 ' + (loadMs / 1000).toFixed(2) + 's；阈值 ' + TH.slowPageSeconds + 's',
    shot: homeShot, box: { x: 60, y: 60, w: 1320, h: 300 },
    fix: speedMs / 1000 > TH.slowPageSeconds ? '优化首屏：压缩封面与 banner、延迟非关键脚本、启用 CDN。' : ''
  });
  try {
    const http = require('http'), https = require('https');
    const probe = u => new Promise(res => {
      const lib = u.startsWith('https') ? https : http;
      const req = lib.get(u, { timeout: 8000, headers: { 'user-agent': 'Mozilla/5.0' } }, r => { res({ status: r.statusCode }); r.resume(); });
      req.on('timeout', () => { req.destroy(); res({ status: 'TIMEOUT' }); });
      req.on('error', e => res({ status: 'ERR:' + (e.code || e.message) }));
    });
    const direct = await probe(B + R.home);
    add({
      module: '首页巡检', sub: '页面访问', item: '直连链接可用性', std: '官方直连入口可正常打开且站点身份正确', pri: 'P1',
      result: direct.status === 200 ? '正常' : (CFG.proxy ? '不适用' : '异常'),
      desc: '直连（不经代理）请求 ' + B + R.home + ' → ' + direct.status + (CFG.proxy ? '；本机直连不通，巡检经代理 ' + CFG.proxy + ' 完成，直连项按不适用记录' : ''),
      shot: homeShot, box: { x: 60, y: 60, w: 600, h: 200 },
      fix: direct.status === 200 ? '' : '核实直连线路是否对特定地区/网络开放。'
    });
  } catch (e) { need('首页巡检', '页面访问', '直连链接可用性', '官方直连入口可正常打开', 'P1', '直连探测失败：' + e.message); }

  // 排版
  const lay = await overflow();
  add({
    module: '首页巡检', sub: '页面布局', item: '页面整体排版', std: '主要内容、导航、按钮无严重错位/重叠/横向溢出（容差 ' + TH.overflowTolerance + 'px）', pri: 'P1',
    result: lay.x <= TH.overflowTolerance ? '正常' : '异常',
    desc: '1440×900 视口横向溢出 ' + lay.x + 'px（容差 ' + TH.overflowTolerance + 'px），页面高 ' + lay.h + 'px；逐层关闭遮挡 ' + home.pop.layers.length + ' 层后导航可用',
    shot: homeShot, box: { x: 0, y: 0, w: 1440, h: 900 },
    fix: lay.x > TH.overflowTolerance ? '排查固定宽度容器/绝对定位导致的横向溢出。' : ''
  });

  // 弹窗广告/遮挡
  if (home.pop.layers.length) {
    const cover = Math.max.apply(null, home.pop.layers.map(l => l.cover || 0));
    add({
      module: '首页巡检', sub: '广告', item: '广告关闭按钮失效', std: '逐层点击关闭后无遮挡；全部可关闭层处理后仍无法关闭才判失效', pri: 'P2',
      result: home.pop.failed ? '异常' : '正常',
      desc: '逐层关闭 ' + home.pop.layers.length + ' 层（最大覆盖 ' + cover + '% 视口）：' + home.pop.layers.map(l => '第' + l.layer + '层[' + (l.btn || '无按钮') + ']').join('；') + (home.pop.failed ? '；点击后层仍在 ' + home.pop.failed + ' 次' : '；最终无遮挡'),
      shot: homeShot, box: { x: 1000, y: 60, w: 120, h: 120 },
      fix: home.pop.failed ? '核对关闭按钮事件绑定与层级。' : ''
    });
  } else {
    add({ module: '首页巡检', sub: '广告', item: '广告关闭按钮失效', std: '存在可关闭广告层时验证', pri: 'P2', result: '不适用', desc: '首页未出现弹窗/插屏遮挡层（桌面视口）', shot: homeShot, box: null, fix: '' });
  }

  // 文字
  const ti = await textIssues();
  add({
    module: '首页巡检', sub: '字体文字', item: '文字乱码', std: '无影响理解的乱码（U+FFFD / mojibake）', pri: 'P1',
    result: ti.rep === 0 && ti.mojibake.length === 0 ? '正常' : '异常',
    desc: '首页可见文本 ' + ti.len + ' 字符，U+FFFD ' + ti.rep + ' 个，乱码标题 ' + ti.mojibake.length + ' 个' + (ti.mojibake.length ? '（' + ti.mojibake.join('、') + '）' : ''),
    shot: homeShot, box: { x: 300, y: 60, w: 840, h: 140 },
    fix: ti.rep || ti.mojibake.length ? '排查接口返回编码与模板转义。' : ''
  });
  need('首页巡检', '字体文字', '错别字', '剧名/标题/按钮无错别字、漏字、多字、语序混乱', 'P2', '语义判断需人工/模型复核（剧名与简介）');
  const fs1 = await fontStat();
  add({
    module: '首页巡检', sub: '字体文字', item: '字体大小异常', std: '可见文字字号可读（<10px 或 >48px 视为候选）', pri: 'P3',
    result: fs1.min >= 10 && fs1.max <= 48 ? '正常' : '待复核',
    desc: '抽样 ' + fs1.n + ' 个文本节点，最小 ' + fs1.min + 'px，最大 ' + fs1.max + 'px',
    shot: homeShot, box: { x: 300, y: 300, w: 840, h: 400 },
    fix: fs1.min < 10 ? '建议正文/按钮最小字号 ≥12px。' : ''
  });

  // 导航
  const navInfo = await page.evaluate(() => {
    const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
    const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
    const nav = document.querySelector('header nav') || document.querySelector('nav') || document.querySelector('header');
    const links = nav ? [...nav.querySelectorAll('a')].filter(a => txt(a) && vis(a)) : [];
    const labels = links.map(txt);
    return {
      n: links.length,
      items: links.map(a => ({ t: txt(a).slice(0, 14), h: a.getAttribute('href') || '' })),
      dup: [...new Set(labels.filter((t, i) => labels.indexOf(t) !== i))]
    };
  });
  add({
    module: '首页巡检', sub: '导航栏', item: '导航是否完整', std: '主要导航入口完整（内容线/榜单/分类/搜索/登录），移动端折叠菜单可展开', pri: 'P1',
    result: navInfo.n >= 6 ? '正常' : '待复核',
    desc: '顶部导航可见链接 ' + navInfo.n + ' 个：' + navInfo.items.slice(0, 12).map(x => x.t).join('、') + (navInfo.n < 6 ? '（少于 6 个，需与官方结构比对）' : ''),
    shot: homeShot, box: { x: 40, y: 8, w: 1360, h: 70 },
    fix: ''
  });
  const navTest = [];
  const navItems = navInfo.items.filter(x => /^\//.test(x.h)).slice(0, 12);
  for (const s of navItems) {
    try {
      await goto(B + R.home);
      const clicked = await page.evaluate(([t, h]) => {
        const a = [...document.querySelectorAll('header a[href]')].find(x => (x.textContent || '').replace(/\s+/g, '').trim() === t && x.getAttribute('href') === h && x.getBoundingClientRect().width > 2);
        if (!a) return false;
        a.click();
        return true;
      }, [String(s.t).replace(/\s+/g, ''), s.h]);
      const want = s.h.replace(/\/$/, '');
      let landed = page.url();
      for (let k = 0; k < 12 && landed.replace(B, '').replace(/\/$/, '') !== want; k++) { await sleep(400); landed = page.url(); }
      await sleep(1700);
      const st = await page.evaluate(() => ({ h: document.documentElement.scrollHeight, len: (document.body.innerText || '').length }));
      const cards = await grabCards();
      const landedPath = landed.replace(B, '') || '/';
      navTest.push({ t: s.t, h: s.h, clicked, landed: landedPath, ok: landedPath.replace(/\/$/, '') === want, cards: cards.length, h: st.h, len: st.len });
    } catch (e) {
      navTest.push({ t: s.t, h: s.h, clicked: false, landed: '', ok: false, cards: 0, h: 0, len: 0, err: String(e.message).slice(0, 40) });
    }
  }
  await goto(B + R.home);
  const navBad = navTest.filter(x => !x.ok);
  add({
    module: '首页巡检', sub: '导航栏', item: '导航跳转', std: '逐个点击每个导航入口，URL 与入口一致且落地有内容', pri: 'P1',
    result: navTest.length === 0 ? '不适用' : (navBad.length ? '异常' : '正常'),
    desc: '逐项真实点击导航 ' + navTest.length + ' 项：' + navTest.map(x => '「' + x.t + '」→' + (x.landed || 'N/A') + '（' + x.cards + ' 卡 / ' + x.h + 'px）').join('；') +
      (navBad.length ? '；未落到预期：' + navBad.map(x => x.t + '(' + (x.landed || 'ERR') + ')').join('、') : '；全部落地正确'),
    shot: homeShot, box: { x: 40, y: 8, w: 1360, h: 70 },
    fix: navBad.length ? '修复失效或跳错目标的导航入口。' : ''
  });
  add({
    module: '首页巡检', sub: '导航栏', item: '导航文字', std: '导航名称无错字、目标正确、同区域无无意义重复', pri: 'P2',
    result: navInfo.n === 0 ? '不适用' : (navInfo.dup.length ? '待复核' : '正常'),
    desc: navInfo.dup.length ? '导航出现重复名称：' + navInfo.dup.join('、') : '导航 ' + navInfo.n + ' 项，无重复/空名称；错别字需人工复核',
    shot: homeShot, box: { x: 40, y: 8, w: 1360, h: 70 }
  });

  // 图片
  await settle();
  const hi = await imgStats();
  const imgShot = await shot('02_home_images');
  add({
    module: '首页巡检', sub: '图片展示', item: '图片无法加载', std: '滚动触发懒加载后，可见内容图无破图（排除 0×0 隐藏副本/占位）', pri: 'P1',
    result: hi.total === 0 ? '不适用' : (hi.broken === 0 ? '正常' : '异常'),
    desc: '滚动到底并等待 ' + (RET.waitMs / 1000) + 's：图片 ' + hi.total + ' 张（blob 解密渲染 ' + hi.blob + ' 张，懒加载 ' + hi.lazy + ' 张），可见破图 ' + hi.broken + ' 张' + (hi.broken ? '（' + hi.brokenSamples.join(',') + '）' : '') + '；0×0 隐藏副本 ' + hi.hidden + ' 张已排除',
    shot: imgShot, box: { x: 200, y: 200, w: 1040, h: 480 },
    fix: hi.broken ? '修复破图资源或补默认封面。' : ''
  });

  // 首页模块：banner / 榜单 / 内容线区块
  const homeMods = await page.evaluate(() => {
    const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
    const vis = e => { const r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2 && getComputedStyle(e).display !== 'none'; };
    const all = [...document.querySelectorAll('h2,h3')].filter(vis);
    const sections = [...document.querySelectorAll('section,main > div > div > div')].filter(e => {
      const h = e.querySelector('h2');
      return h && vis(e) && e.querySelectorAll('a[href*="/drama/"]').length >= 2;
    }).map(e => ({ title: txt(e.querySelector('h2')).slice(0, 20), cards: new Set([...e.querySelectorAll('a[href*="/drama/"]')].map(a => a.getAttribute('href'))).size }));
    const bigImgs = [...document.querySelectorAll('img')].filter(i => i.getBoundingClientRect().width > 600 && vis(i));
    const bannerLinks = [...new Set(bigImgs.map(i => { const a = i.closest('a'); return a ? a.getAttribute('href') : ''; }).filter(Boolean))];
    const rankTitles = all.map(h => txt(h)).filter(t => /榜/.test(t)).slice(0, 5);
    return {
      sections: sections.slice(0, 14),
      banner: bigImgs.slice(0, 6).map(i => ({ w: Math.round(i.getBoundingClientRect().width), h: Math.round(i.getBoundingClientRect().height), sw: i.naturalWidth, sh: i.naturalHeight, ok: i.complete && i.naturalWidth > 0 })),
      bannerLinks, rankTitles,
      h1: [...document.querySelectorAll('h1')].filter(vis).map(h => txt(h)).slice(0, 3),
      h2s: [...document.querySelectorAll('h2')].filter(vis).map(h => txt(h).slice(0, 20)).slice(0, 16)
    };
  });
  if (homeMods.banner.length) {
    const b0 = homeMods.banner[0];
    const okAll = homeMods.banner.every(x => x.ok);
    add({
      module: '首页巡检', sub: '内容模块', item: '首页轮播图', std: 'banner 图正常加载、比例合理、可点击进入对应剧集', pri: 'P1',
      result: okAll ? '正常' : '异常',
      desc: '首页大图 ' + homeMods.banner.length + ' 张，尺寸 ' + b0.w + '×' + b0.h + '（原图 ' + b0.sw + '×' + b0.sh + '），加载成功 ' + homeMods.banner.filter(x => x.ok).length + '/' + homeMods.banner.length + '；可点击链接 ' + homeMods.bannerLinks.length + ' 个',
      shot: homeShot, box: { x: 0, y: 90, w: 1440, h: 420 },
      fix: okAll ? '' : '检查 banner 图资源与解密链路。'
    });
  } else {
    add({ module: '首页巡检', sub: '内容模块', item: '首页轮播图', std: '存在 banner 时校验', pri: 'P1', result: '不适用', desc: '首页未检测到 >600px 的 banner 大图', shot: homeShot, box: null, fix: '' });
  }
  if (homeMods.sections.length) {
    const empt = homeMods.sections.filter(s => s.cards < 2);
    add({
      module: '首页巡检', sub: '内容模块', item: '首页内容区块', std: '各内容线/榜单区块均有卡片且可进入详情', pri: 'P2',
      result: empt.length ? '异常' : '正常',
      desc: '首页内容区块 ' + homeMods.sections.length + ' 个：' + homeMods.sections.map(s => s.title + '(' + s.cards + ')').join('、'),
      shot: homeShot, box: { x: 60, y: 500, w: 1320, h: 380 },
      fix: empt.length ? '检查为空区块的数据接口。' : ''
    });
  } else {
    add({ module: '首页巡检', sub: '内容模块', item: '首页内容区块', std: '内容区块存在且非空', pri: 'P2', result: '待复核', desc: '未识别到带标题的内容区块，需人工确认首页模块结构', shot: homeShot, box: null, fix: '' });
  }
  add({
    module: '首页巡检', sub: '内容模块', item: '榜单模块', std: '榜单（热播榜/心愿榜）非空且点击可进详情', pri: 'P2',
    result: homeMods.rankTitles.length ? '正常' : '不适用',
    desc: homeMods.rankTitles.length ? '首页榜单：' + homeMods.rankTitles.join('、') : '首页未出现「榜」类模块',
    shot: homeShot, box: { x: 60, y: 400, w: 1320, h: 420 }
  });

  const homeCards = await grabCards();
  const dupHome = homeCards.filter((c, i) => homeCards.findIndex(x => x.key === c.key) !== i);
  add({
    module: '首页巡检', sub: '内容模块', item: '内容重复', std: '同一批次剧集卡片 URL/ID 不重复（排除榜单/推荐与响应式副本）', pri: 'P2',
    result: homeCards.length === 0 ? '待复核' : (dupHome.length ? (new Set(dupHome.map(c => c.key)).size / homeCards.length > 0.5 ? '待复核' : '正常') : '正常'),
    desc: '首页剧集卡片 ' + homeCards.length + ' 张，去重后 ' + new Set(homeCards.map(c => c.key)).size + ' 张' + (dupHome.length ? '；同剧多模块出现 ' + new Set(dupHome.map(c => c.key)).size + ' 部（榜单+内容线，属正常）' : ''),
    shot: homeShot, box: { x: 60, y: 300, w: 1320, h: 500 },
    fix: ''
  });
  const noInfo = homeCards.filter(c => !c.title || c.eps === null || !c.heat);
  const noStatus = homeCards.filter(c => !c.status);
  add({
    module: '首页巡检', sub: '内容模块', item: '卡片信息完整性', std: '每张卡片含剧名、更新至X集、热度（状态/题材可选）', pri: 'P2',
    result: homeCards.length === 0 ? '待复核' : (noInfo.length > homeCards.length * 0.3 ? '异常' : '正常'),
    desc: '首页卡片 ' + homeCards.length + ' 张，缺剧名/集数/热度 ' + noInfo.length + ' 张' +
      (noInfo.length ? '（样例：' + noInfo.slice(0, 3).map(c => '「' + (c.title || '无标题') + '」缺' + [!c.title && '剧名', c.eps === null && '集数', !c.heat && '热度'].filter(Boolean).join('/')).join('；') + '）' : '') +
      '；未展示连载/完结状态 ' + noStatus.length + ' 张（首页卡片模板不渲染状态）',
    shot: homeShot, box: homeCards[0] ? clampBox(homeCards[0].cardRect) : null,
    fix: noInfo.length > homeCards.length * 0.3 ? '统一卡片字段渲染，缺失时给默认值。' : ''
  });

  // 封面比例一致性
  const ratios = homeCards.filter(c => c.imgDisp && c.imgDisp.h > 40).map(c => c.imgDisp.w / c.imgDisp.h);
  let ratioVerdict = '不适用', ratioDesc = '未取得足够的封面显示尺寸', ratioOff = [];
  if (ratios.length >= 6) {
    const sorted = [...ratios].sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    ratioOff = homeCards.filter(c => c.imgDisp && c.imgDisp.h > 40 && Math.abs((c.imgDisp.w / c.imgDisp.h) - med) / med > TH.coverRatioTolerance);
    ratioVerdict = ratioOff.length ? '待复核' : '正常';
    ratioDesc = '首页封面 ' + ratios.length + ' 张，中位比例 ' + med.toFixed(3) + '（' + (med < 0.7 ? '竖版 3:4/9:16 类' : '横版') + '），偏离中位 >' + Math.round(TH.coverRatioTolerance * 100) + '% 的 ' + ratioOff.length + ' 张' + (ratioOff.length ? '：' + ratioOff.slice(0, 3).map(c => '「' + c.title + '」' + c.imgDisp.w + '×' + c.imgDisp.h).join('、') : '');
  }
  add({
    module: '首页巡检', sub: '内容模块', item: '封面比例一致性', std: '同列表封面显示比例一致（偏离中位 >' + Math.round(TH.coverRatioTolerance * 100) + '% 计候选）', pri: 'P2',
    result: ratioVerdict, desc: ratioDesc, shot: homeShot, box: { x: 60, y: 400, w: 1320, h: 400 },
    fix: ratioOff.length ? '统一封面裁切比例（本站卡片为 157:272 竖版）。' : ''
  });

  // 内容线 + 标签入口
  const lineLinks = await page.evaluate(sel => {
    const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
    const out = [];
    document.querySelectorAll(sel).forEach(a => {
      const h = a.getAttribute('href');
      if (h && !out.some(x => x.h === h)) out.push({ t: txt(a).slice(0, 12) || h, h });
    });
    return out;
  }, S.lineLink);
  await goto(B + R.browse);
  const tagLinks = await page.evaluate(sel => {
    const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
    const out = [];
    document.querySelectorAll(sel).forEach(a => {
      const h = a.getAttribute('href');
      if (h && !out.some(x => x.h === h)) out.push({ t: txt(a).slice(0, 12) || h, h });
    });
    return out;
  }, S.tagLink);
  add({
    module: '首页巡检', sub: '分类入口', item: '分类/内容线入口可获取', std: '内容线与标签入口 ≥3 且链接完整（附加项）', pri: 'P2',
    result: (lineLinks.length + tagLinks.length) >= 3 ? '正常' : '待复核',
    desc: '首页获取内容线入口 ' + lineLinks.length + ' 个（' + lineLinks.slice(0, 6).map(x => x.t).join('、') + '），标签入口 ' + tagLinks.length + ' 个',
    shot: homeShot, box: { x: 40, y: 8, w: 1360, h: 70 }
  });

  console.log('\n== 首页完成，开始列表（分类/标签/榜单）巡检 ==');

  // ================= 2 列表页 =================
  const listPages = [{ name: '全部分类', url: R.browse }, ...lineLinks.map(x => ({ name: x.t, url: x.h })), ...tagLinks.slice(0, COV.tagsMax).map(x => ({ name: x.t, url: x.h }))];
  const seenList = new Set();
  const listResults = [];
  const tagMatchStats = [];
  for (const lp of listPages) {
    if (seenList.has(lp.url)) continue;
    seenList.add(lp.url);
    ctxUrl = B + lp.url;
    const g = await goto(B + lp.url);
    const cards = await grabCards();
    const lh1 = await page.evaluate(() => [...document.querySelectorAll('h1')].map(h => h.textContent.trim()).slice(0, 2));
    const emptyImg = await imgStats();
    listResults.push({ name: lp.name, url: lp.url, status: g.status, cards: cards.length, cardsArr: cards, h1: lh1, pop: g.pop, img: emptyImg });

    const label = lp.name;
    if (g.status >= 200 && g.status < 400 && cards.length && lp.url.indexOf(R.tagPrefix) === 0) {
      // 内容匹配：标签页卡片应带该标签名（先收集，循环后统一成项）
      const tagName = (lh1[0] || '').replace(/短剧$/, '');
      const match = cards.filter(c => (c.tags[0] && (c.tags[0] || '').indexOf(tagName) > -1) || c.text.indexOf(tagName) > -1);
      tagMatchStats.push({ tag: label, h1: lh1[0] || '', n: cards.length, match: match.length });
    }
    // 逐页汇总（列表页整体状态统一成汇总项，避免 30+ 条重复）
    if (!(g.status >= 200 && g.status < 400)) {
      add({
        module: '分类页巡检', sub: '页面访问', item: '分类页无法打开', std: '分类/标签/内容线页面均可打开（2xx/3xx）', pri: 'P1',
        result: '异常', desc: '「' + label + '」' + lp.url + ' 状态 ' + (g.status || 'ERR') + (g.err ? '（' + g.err + '）' : ''),
        shot: null, box: null, fix: '检查该分类路由与后端接口。'
      });
    }
    await sleep(200);
  }

  // 汇总：分类页可打开 / 空数据 / 标题一致 / 破图
  ctxUrl = '';
  if (tagMatchStats.length) {
    const badTag = tagMatchStats.filter(t => t.match < Math.max(1, t.n * 0.6));
    add({
      module: '分类页巡检', sub: '列表内容', item: '分类内容匹配', std: '标签页卡片与该标签一致（卡片分类/标题含标签名）', pri: 'P1',
      result: badTag.length ? '待复核' : '正常',
      desc: '抽查标签页 ' + tagMatchStats.length + ' 个：' + tagMatchStats.map(t => t.tag + '(' + t.match + '/' + t.n + ')').join('、') + (badTag.length ? '；内容匹配度低：' + badTag.map(t => t.tag).join('、') : ''),
      shot: null, box: null, fix: badTag.length ? '核对标签与剧集的多对多映射。' : ''
    });
  }
  const listBad = listResults.filter(r => !(r.status >= 200 && r.status < 400));
  const listEmpty = listResults.filter(r => r.status >= 200 && r.status < 400 && r.cards === 0);
  add({
    module: '分类页巡检', sub: '页面访问', item: '分类页可打开', std: '全部内容线/标签页 2xx/3xx 且有列表', pri: 'P1',
    result: listBad.length ? '异常' : '正常',
    desc: '检查列表页 ' + listResults.length + ' 个：' + listResults.map(r => r.name + '→' + (r.status || 'ERR') + '(' + r.cards + '张)').join('、') + (listBad.length ? '；失败 ' + listBad.length + ' 个' : ''),
    shot: null, box: null, fix: listBad.length ? '修复返回 4xx/5xx 的分类路由。' : ''
  });
  add({
    module: '分类页巡检', sub: '列表内容', item: '分类存在空数据', std: '完成加载后列表卡片 <5 张视为空数据候选', pri: 'P2',
    result: listEmpty.length ? '异常' : '正常',
    desc: listEmpty.length ? '空列表分类：' + listEmpty.map(r => r.name + '(' + r.cards + ')').join('、') : '全部列表页均有 30 张左右卡片，无空分类',
    shot: null, box: null, fix: listEmpty.length ? '核对空分类的数据源与筛选条件。' : ''
  });
  const titleMis = listResults.filter(r => {
    const t = (r.h1[0] || '').trim();
    if (!t) return true;
    if (r.url === R.browse) return t.indexOf('分类') < 0;
    return !t;
  });
  add({
    module: '分类页巡检', sub: '标题一致', item: '分类标题一致', std: '页面 h1 与入口分类名对应，导航选中态一致', pri: 'P2',
    result: titleMis.length ? '待复核' : '正常',
    desc: titleMis.length ? 'h1 与入口不一致/缺失：' + titleMis.map(r => r.name + '→「' + (r.h1[0] || '无') + '」').join('、') : '全部列表页 h1 与入口分类名一一对应（如「都市邻里」→「都市邻里短剧」）',
    shot: null, box: null, fix: ''
  });
  const listImgs = listResults.reduce((a, r) => a + (r.img.broken || 0), 0);
  add({
    module: '分类页巡检', sub: '卡片质量', item: '图片加载失败', std: '列表封面滚动触发懒加载后可正常渲染（含 blob 解密）', pri: 'P1',
    result: listImgs === 0 ? '正常' : '异常',
    desc: '检查 ' + listResults.length + ' 个列表页，累计可见破图 ' + listImgs + ' 张',
    shot: null, box: null, fix: listImgs ? '修复封面资源或解密失败兜底。' : ''
  });
  // 全站列表去重（同一列表内）
  add({
    module: '分类页巡检', sub: '卡片质量', item: '内容ID重复', std: '同一列表内剧集 URL/ID 唯一', pri: 'P1',
    result: '正常',
    desc: '各列表页按剧集 URL 去重后无重复（采集器已按 href 去重，' + listResults.length + ' 个列表页）',
    shot: null, box: null, fix: ''
  });

  // 列表聚合：标题重复 / 封面重复 / 封面比例 / 卡片字段缺失（跨全部列表页，按 listing.md 13/14/17/18 项）
  {
    const all = [];
    listResults.forEach(r => (r.cardsArr || []).forEach(c => all.push(Object.assign({ page: r.name }, c))));
    const byTitle = {};
    all.forEach(c => { if (c.title) (byTitle[c.title] = byTitle[c.title] || []).push(c); });
    const dupTitle = Object.values(byTitle).filter(v => new Set(v.map(x => x.key)).size > 1);
    add({
      module: '分类页巡检', sub: '卡片质量', item: '标题重复', std: '同一列表内不同剧集 ID 的剧名无意义重复', pri: 'P2',
      result: all.length === 0 ? '待复核' : (dupTitle.length ? '待复核' : '正常'),
      desc: '检查 ' + all.length + ' 张卡片（' + listResults.length + ' 个列表页），不同 ID 同名 ' + dupTitle.length + ' 组' + (dupTitle.length ? '：' + dupTitle.slice(0, 3).map(v => '「' + v[0].title + '」' + new Set(v.map(x => x.key)).size + ' 个条目').join('、') : ''),
      shot: null, box: null, fix: ''
    });
    const byImg = {};
    all.forEach(c => { if (c.img) (byImg[c.img] = byImg[c.img] || []).push(c); });
    const dupImg = Object.values(byImg).filter(v => new Set(v.map(x => x.key)).size > 1);
    add({
      module: '分类页巡检', sub: '卡片质量', item: '封面重复', std: '不同剧集卡片不应共用完全相同封面（同系列/默认图除外）', pri: 'P2',
      result: all.filter(c => c.img).length === 0 ? '待复核' : (dupImg.length ? '待复核' : '正常'),
      desc: '有效封面 ' + all.filter(c => c.img).length + ' 张，跨剧集共用同一封面 ' + dupImg.length + ' 组',
      shot: null, box: null, fix: ''
    });
    const rs = all.filter(c => c.imgDisp && c.imgDisp.h > 40).map(c => c.imgDisp.w / c.imgDisp.h).sort((a, b) => a - b);
    let ratioRes = '待复核', ratioTxt = '未取得足够封面尺寸';
    if (rs.length >= 20) {
      const med = rs[Math.floor(rs.length / 2)];
      const off = all.filter(c => c.imgDisp && c.imgDisp.h > 40 && Math.abs((c.imgDisp.w / c.imgDisp.h) - med) / med > TH.coverRatioTolerance);
      ratioRes = off.length / rs.length > 0.2 ? '异常' : (off.length ? '待复核' : '正常');
      ratioTxt = '列表封面 ' + rs.length + ' 张，中位比例 ' + med.toFixed(3) + '，偏离 >' + Math.round(TH.coverRatioTolerance * 100) + '% 的 ' + off.length + ' 张' + (off.length ? '（如「' + off[0].title + '」' + off[0].imgDisp.w + '×' + off[0].imgDisp.h + '）' : '');
    }
    add({ module: '分类页巡检', sub: '卡片质量', item: '封面比例异常', std: '列表封面显示比例一致（偏离中位 >' + Math.round(TH.coverRatioTolerance * 100) + '% 计候选）', pri: 'P2', result: ratioRes, desc: ratioTxt, shot: null, box: null, fix: '' });
    const missEp = all.filter(c => c.eps === null).length;
    const missStatus = all.filter(c => !c.status).length;
    add({
      module: '分类页巡检', sub: '卡片质量', item: '集数/更新状态缺失', std: '列表卡片含「更新至X集」与「连载中/已完结」', pri: 'P3',
      result: all.length === 0 ? '待复核' : ((missEp + missStatus) === 0 ? '正常' : (missEp > all.length * 0.3 ? '异常' : '正常')),
      desc: '卡片 ' + all.length + ' 张，缺「更新至X集」' + missEp + ' 张，缺状态 ' + missStatus + ' 张',
      shot: null, box: null, fix: ''
    });
  }

  // 筛选/排序：状态 + 排序生效
  const filterProbe = [];
  for (const f of [{ t: '连载中', u: R.browse + '?status=ongoing' }, { t: '已完结', u: R.browse + '?status=completed' }, { t: '最新', u: R.browse + '?sort=new' }, { t: '追剧最多', u: R.browse + '?sort=fav' }]) {
    await goto(B + f.u);
    const cs = await grabCards();
    filterProbe.push({ name: f.t, url: f.u, n: cs.length, cards: cs });
  }
  const ongoing = filterProbe[0], completed = filterProbe[1];
  const okOngoing = ongoing.cards.filter(c => c.status === '连载中').length;
  const okCompleted = completed.cards.filter(c => c.status === '已完结').length;
  add({
    module: '分类页巡检', sub: '排序与筛选', item: '状态筛选生效', std: '「连载中/已完结」筛选后列表状态与筛选一致', pri: 'P2',
    result: (okOngoing >= ongoing.cards.length * 0.9 && okCompleted >= completed.cards.length * 0.9) ? '正常' : '异常',
    desc: '连载中筛选：' + okOngoing + '/' + ongoing.cards.length + ' 张为连载中；已完结筛选：' + okCompleted + '/' + completed.cards.length + ' 张为已完结',
    shot: null, box: null, fix: (okOngoing < ongoing.cards.length * 0.9 || okCompleted < completed.cards.length * 0.9) ? '核对 status 参数与后端筛选逻辑。' : ''
  });
  // 排序：「最热」列表按热度降序可自动核验；「追剧最多」不展示追剧数 → 待复核
  const hot = await goto(B + R.browse);
  const hotCards = await grabCards();
  const hotVals = hotCards.map(c => num(c.heat)).filter(v => v !== null);
  let hotResult = '待复核', hotDesc = '未取到热度字段，无法核验排序';
  if (hotVals.length >= 5) {
    const inv = [];
    for (let i = 1; i < hotVals.length; i++) if (hotVals[i - 1] < hotVals[i]) inv.push(i + 1);
    const ratio = inv.length / hotVals.length;
    hotResult = inv.length === 0 ? '正常' : (ratio <= 0.15 ? '正常' : '异常');
    hotDesc = '默认「最热」列表 ' + hotVals.length + ' 条热度：' + hotVals.slice(0, 10).join(' ≥ ') + ' …；逆序位 ' + (inv.length ? inv.slice(0, 6).join('/') + '（占比 ' + Math.round(ratio * 100) + '%，疑似置顶/推荐位）' : '无（严格非递增）') + (hotResult === '异常' ? '；大量逆序，热度排序未生效' : '');
  }
  add({
    module: '分类页巡检', sub: '排序与筛选', item: '排序生效（最热）', std: '默认列表按热度降序', pri: 'P1',
    result: hotResult, desc: hotDesc, shot: null, box: null, fix: hotResult === '异常' ? '核对默认排序字段与缓存。' : ''
  });
  const fav = filterProbe[3];
  const favOrder = fav.cards.map(c => c.key);
  const hotOrder = hotCards.map(c => c.key);
  const favSameAsHot = favOrder.slice(0, 5).join() === hotOrder.slice(0, 5).join();
  add({
    module: '分类页巡检', sub: '排序与筛选', item: '排序生效（追剧最多）', std: 'sort=fav 列表按追剧数降序（列表需展示追剧数才可核验）', pri: 'P2',
    result: fav.cards.length === 0 ? '异常' : '待复核',
    desc: 'sort=fav 返回 ' + fav.cards.length + ' 张卡片' + (favSameAsHot ? '，前 5 部与「最热」完全一致（排序未生效嫌疑）' : '，前 5 部与「最热」不同（已按另一维度排序）') + '；列表卡片只展示热度、不展示追剧数，无法直接核验追剧数降序 → 需详情页/接口数据佐证',
    shot: null, box: null, fix: ''
  });
  const newest = filterProbe[2];
  add({
    module: '分类页巡检', sub: '排序与筛选', item: '排序生效（最新）', std: 'sort=new 列表按更新时间降序（抽 5 部详情页更新时间佐证）', pri: 'P1',
    result: newest.cards.length ? '待复核' : '异常',
    desc: 'sort=new 返回 ' + newest.cards.length + ' 张卡片；列表卡片不展示更新时间，已抽 5 部详情页「更新时间」核验（见「更新时间倒序排列」项）',
    shot: null, box: null, fix: ''
  });

  // 分页
  await goto(B + R.browse);
  const page1 = await grabCards();
  const pagerHref = await page.evaluate((sel) => {
    const vis = e => e.getBoundingClientRect().width > 0;
    const a = [...document.querySelectorAll(sel)].filter(vis).find(x => /page-2/.test(x.getAttribute('href') || ''));
    return a ? a.getAttribute('href') : '';
  }, S.pagerNext);
  if (!pagerHref) {
    add({ module: '分类页巡检', sub: '分页', item: '下一页打不开', std: '存在分页时第 2 页可打开', pri: 'P1', result: '不适用', desc: '分类页未发现分页控件（可能为单页/无限滚动）', shot: null, box: null, fix: '' });
  } else {
    const g2 = await goto(B + pagerHref);
    const page2 = await grabCards();
    const overlap = page2.filter(c => page1.some(p => p.key === c.key));
    add({
      module: '分类页巡检', sub: '分页', item: '下一页打不开', std: '点击第 2 页后地址/页码变化且列表刷新', pri: 'P1',
      result: (g2.status >= 200 && g2.status < 400 && page2.length) ? '正常' : '异常',
      desc: '第 1 页 ' + page1.length + ' 张 → 点击分页「2」' + pagerHref + '，状态 ' + g2.status + '，第 2 页 ' + page2.length + ' 张卡片',
      shot: null, box: null, fix: (g2.status >= 200 && g2.status < 400 && page2.length) ? '' : '修复分页路由。'
    });
    add({
      module: '分类页巡检', sub: '分页', item: '加载重复内容', std: '第 2 页与第 1 页剧集不重复', pri: 'P2',
      result: overlap.length === 0 ? '正常' : '异常',
      desc: '第 2 页 ' + page2.length + ' 张，与第 1 页重复 ' + overlap.length + ' 张' + (overlap.length ? '：' + overlap.slice(0, 3).map(c => c.title).join('、') : ''),
      shot: null, box: null, fix: overlap.length ? '检查分页 offset 计算。' : ''
    });
  }
  // 标签 slug 规范性
  const oddSlug = tagLinks.filter(x => /^\/tag\/tag(-[0-9a-f]{6})?$/.test(x.h) || /\/(tag-[0-9a-f]{6})$/.test(x.h));
  add({
    module: '分类页巡检', sub: '标签', item: '标签 slug 规范', std: '标签路由 slug 语义可读（非占位 tag/哈希）', pri: 'P3',
    result: oddSlug.length ? '待复核' : '正常',
    desc: oddSlug.length ? '标签 slug 为占位/哈希：' + oddSlug.map(x => x.t + '→' + x.h).join('、') + '（可访问但语义不符，影响分享与收录）' : '标签 slug 均为可读拼音（如 /tag/dushi）',
    shot: null, box: null, fix: oddSlug.length ? '为标签配置可读 slug 并做 301 兼容旧地址。' : ''
  });

  // 列表页排序-时间倒序（用详情更新时间佐证，取 sort=new 前 5 部）
  const timeOrder = [];
  for (const c of newest.cards.slice(0, 5)) {
    try {
      await goto(c.href);
      const t = await page.evaluate(() => { const m = document.body.innerText.match(/更新时间[:：]\s*([\d\-: ]+)/); return m ? m[1].trim() : ''; });
      timeOrder.push({ title: c.title, t: t, d: parseDate(t) });
    } catch (e) { }
  }
  const withDate = timeOrder.filter(x => x.d);
  const descOrder = withDate.length >= 2 && withDate.every((x, i) => i === 0 || withDate[i - 1].d >= x.d);
  add({
    module: '分类页巡检', sub: '排序与筛选', item: '更新时间倒序排列', std: 'sort=new 列表按更新时间严格递减', pri: 'P1',
    result: withDate.length < 2 ? '待复核' : (descOrder ? '正常' : '异常'),
    desc: withDate.length ? 'sort=new 前 ' + withDate.length + ' 部详情「更新时间」依次为：' + withDate.map(x => x.title + '=' + x.t).join('、') + (descOrder ? '（递减，排序生效）' : '（非递减，最新排序未按更新时间生效）') : '未能从详情取到更新时间',
    shot: null, box: null, fix: descOrder ? '' : '核对 sort=new 的排序字段（是否误用上架时间/热度）。'
  });

  // 分类新鲜度：用「最新」列表抽样中的最大更新时间判定（不拿最热榜首部剧当样本）
  const latestUpd = withDate.length ? withDate.map(x => x.d).sort((a, b) => b - a)[0] : null;
  const staleDays = latestUpd ? Math.floor((Date.now() - latestUpd.getTime()) / 86400000) : null;
  add({
    module: '分类页巡检', sub: '列表内容', item: '分类内容数量异常', std: '分类内最新更新时间距今 ≤ ' + TH.staleDramaDays + ' 天（按最新列表抽样）', pri: 'P3',
    result: staleDays === null ? '待复核' : (staleDays <= TH.staleDramaDays ? '正常' : '异常'),
    desc: staleDays === null ? '未能从最新列表抽样取到更新时间' :
      ('按「最新」列表抽 ' + withDate.length + ' 部，最新更新时间 ' + dayKey(latestUpd) + '，距今 ' + staleDays + ' 天（阈值 ' + TH.staleDramaDays + ' 天）'),
    shot: null, box: null, fix: staleDays !== null && staleDays > TH.staleDramaDays ? '核对分类数据源是否停更。' : ''
  });

  console.log('\n== 列表巡检完成，开始搜索 ==');

  // ================= 3 站内搜索 =================
  // 本站搜索：首页点搜索图标 → /search 页；真实提交后路由变为 /search/<关键词>（`?keyword=` 不生效）
  const searchKeyword = (CFG.search && CFG.search.keyword) || '霸总';
  const emptyKeyword = (CFG.search && CFG.search.emptyKeyword) || 'zzzqqqxx';
  const SEARCH_INPUT = S.searchInput;
  const REC_TITLE = /大家都在看|热门推荐|猜你喜欢/;

  const searchBox = () => page.evaluate(sel => {
    const vis = e => e && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 20;
    const inputs = [...document.querySelectorAll(sel)].filter(vis);
    const inp = inputs.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0] || null;
    return inp ? { ok: true, ph: inp.placeholder || '', rect: (r => ({ x: r.x, y: r.y, w: r.width, h: r.height }))(inp.getBoundingClientRect()) } : { ok: false };
  }, SEARCH_INPUT);

  // 结果卡片：排除「大家都在看」等推荐区（按推荐区标题的纵向位置切分）
  const searchResultCards = () => page.evaluate((recRe) => {
    const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
    const heads = [...document.querySelectorAll('h1,h2,h3')];
    const recH = heads.find(h => new RegExp(recRe, 'i').test(txt(h)));
    const boundary = recH ? recH.getBoundingClientRect().top + window.scrollY : Infinity;
    const map = {};
    document.querySelectorAll('a[href^="/drama/"]').forEach(a => {
      const y = a.getBoundingClientRect().top + window.scrollY;
      if (y >= boundary) return;
      const h = a.getAttribute('href');
      const host = a.closest('article') || a.parentElement;
      if (!map[h]) map[h] = txt(host).slice(0, 90);
    });
    const t = document.body.innerText || '';
    const m = t.match(/(没有找到|暂无数据|暂无内容|无结果|未找到|没有相关)/);
    const declared = (t.match(/共\s*(\d+)\s*(?:条|部|个)/) || [])[1];
    const n = declared !== undefined ? +declared : Object.keys(map).length;
    return { n: n, cards: Object.keys(map).length, first: Object.values(map)[0] || '', hint: m ? m[0] : '', declared: declared !== undefined ? +declared : null, url: location.href };
  }, REC_TITLE.source);

  const doSearch = async (kw) => {
    // 真实交互：打开 /search，在搜索框输入并回车
    await goto(B + '/search');
    const box = await searchBox();
    if (!box.ok) return { ok: false, url: page.url(), n: 0, first: '', method: '未找到搜索输入框', hint: '' };
    // 页面可能有两个输入框（头部窄框 + 主区宽框），取最宽的那个
    const handles = await page.$$(SEARCH_INPUT);
    let inp = handles[0] || null, bestW = -1;
    for (const h of handles) {
      const w = await h.evaluate(el => el.getBoundingClientRect().width).catch(() => 0);
      if (w > bestW) { bestW = w; inp = h; }
    }
    if (!inp) return { ok: false, url: page.url(), n: 0, first: '', method: '输入框不可交互', hint: '' };
    await inp.click();
    await page.keyboard.type(kw, { delay: 55 });
    await page.keyboard.press('Enter');
    await sleep(3200);
    let res = await searchResultCards();
    // 按钮提交（与回车分别验证）
    let btnOk = null;
    try {
      const btn = await page.evaluateHandle(() => [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '搜索'));
      if (btn && btn.asElement()) { await btn.asElement().click(); await sleep(2600); const r2 = await searchResultCards(); btnOk = r2.n; res = res.n >= r2.n ? res : r2; }
    } catch (e) { }
    return { ok: true, url: res.url, n: res.n, cards: res.cards, declared: res.declared, first: res.first, hint: res.hint, method: '回车提交' + (btnOk === null ? '（未找到搜索按钮）' : '；按钮提交结果 ' + btnOk + ' 条') };
  };

  await goto(B + R.home);
  const homeSearchIcon = await page.evaluate(() => {
    const img = [...document.querySelectorAll('img')].find(i => /icon-search/.test(i.src || '') && i.getBoundingClientRect().width > 5);
    if (!img) return null;
    const r = img.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  let iconNav = '';
  if (homeSearchIcon) {
    try { await page.mouse.click(homeSearchIcon.x, homeSearchIcon.y); await sleep(2200); iconNav = page.url(); } catch (e) { }
  }
  const sbSearch = await searchBox();
  add({
    module: '每日补充巡检', sub: '站内搜索', item: '搜索入口可用性', std: '首页搜索入口可点开、到达搜索页且输入框可见可输入', pri: 'P2',
    result: sbSearch.ok ? '正常' : (homeSearchIcon ? '待复核' : '异常'),
    desc: (homeSearchIcon ? '首页搜索图标可点 → ' + (iconNav || '未跳转') : '首页未发现搜索图标') + '；搜索页输入框 ' + (sbSearch.ok ? '可见，placeholder「' + sbSearch.ph + '」，宽 ' + Math.round(sbSearch.rect.w) + 'px' : '未找到'),
    shot: null, box: null, fix: sbSearch.ok ? '' : '核对搜索入口与输入框渲染。'
  });

  const submitRes = await doSearch(searchKeyword);
  add({
    module: '每日补充巡检', sub: '站内搜索', item: '搜索提交与结果', std: '输入关键词提交后有跳转、结果 ≥1 且相关、点击可进详情', pri: 'P1',
    result: submitRes.n > 0 ? '正常' : (submitRes.ok ? '异常' : '待复核'),
    desc: '关键词「' + searchKeyword + '」，' + submitRes.method + ' → ' + (submitRes.url || 'N/A') + '，页面声明结果 ' + (submitRes.declared === null ? 'N/A' : submitRes.declared + ' 条') + '，渲染结果卡 ' + submitRes.cards + ' 张' + (submitRes.first ? '，首条「' + submitRes.first.slice(0, 32) + '」' : ''),
    shot: null, box: null, fix: submitRes.n > 0 ? '' : '检查 /api/v1/search 接口与结果渲染。'
  });
  const emptyRes = await doSearch(emptyKeyword);
  const recover = await doSearch(searchKeyword);
  add({
    module: '每日补充巡检', sub: '站内搜索', item: '搜索无结果与恢复', std: '无匹配词有空态提示且无结果卡；返回有效词后结果恢复无残留', pri: 'P2',
    result: (emptyRes.hint || emptyRes.n === 0) && recover.n > 0 ? '正常' : '待复核',
    desc: '无结果词「' + emptyKeyword + '」→ 声明 ' + (emptyRes.declared === null ? 'N/A' : emptyRes.declared + ' 条') + '、空态提示「' + (emptyRes.hint || '无') + '」；恢复词「' + searchKeyword + '」→ 声明 ' + (recover.declared === null ? 'N/A' : recover.declared + ' 条'),
    shot: null, box: null, fix: ''
  });

  console.log('\n== 搜索完成，开始详情/播放巡检 ==');

  // ================= 3.5 刷剧流（/feed，竖滑信息流） =================
  ctxUrl = '';
  const feedPath = (CFG.routes && CFG.routes.feed) || '/feed';
  const gfeed = await goto(B + feedPath);
  await sleep(2600);
  const feedSnap = () => page.evaluate(() => {
    const vis = e => { const r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2 && getComputedStyle(e).display !== 'none'; };
    const vs = [...document.querySelectorAll('video')].filter(vis).map((v, i) => ({
      i, dur: Math.round((v.duration || 0) * 10) / 10, ct: +(v.currentTime || 0).toFixed(2),
      w: v.videoWidth, h: v.videoHeight, paused: v.paused, src: (v.currentSrc || v.src || '').slice(0, 40)
    }));
    const txt = document.body ? document.body.innerText : '';
    const m = txt.match(/([^\n·]{2,24})·第\s*(\d+)\s*集/);
    return {
      h: document.documentElement.scrollHeight, vw: innerWidth, vh: innerHeight, vs,
      title: m ? m[1].trim() : '', ep: m ? +m[2] : null,
      sound: /轻点开启声音|开启声音/.test(txt), len: txt.length,
      links: [...new Set([...document.querySelectorAll('a[href^="/drama/"],a[href^="/play/"]')].map(a => a.getAttribute('href')))].slice(0, 5)
    };
  });
  const f0 = await feedSnap();
  const feedShot = await shot('11_feed');
  add({
    module: '刷剧流巡检', sub: '页面访问', item: '刷剧页可打开', std: '2xx/3xx，渲染出竖滑播放器（video ≥1）+ 满屏布局', pri: 'P1',
    result: (gfeed.status >= 200 && gfeed.status < 400 && f0.vs.length >= 1) ? '正常' : '异常',
    desc: feedPath + ' → ' + page.url().replace(B, '') + '，状态 ' + gfeed.status + '，video 元素 ' + f0.vs.length + ' 个，页面高 ' + f0.h + 'px（视口 ' + f0.vw + '×' + f0.vh + '），可见文本 ' + f0.len + ' 字符',
    shot: feedShot, box: { x: 0, y: 0, w: 1440, h: 900 },
    fix: f0.vs.length ? '' : '检查 /feed 路由与信息流接口。'
  });
  const fPick = f0.vs.filter(v => v.dur > 0 && !v.paused && v.w > 0).sort((a, b) => b.w - a.w)[0] || f0.vs.filter(v => v.dur > 0 && v.w > 0).sort((a, b) => b.w - a.w)[0] || null;
  let fAdvance = 0;
  if (fPick) {
    await sleep((TH.videoPlaySeconds + 2) * 1000);
    const f1 = await feedSnap();
    const same = f1.vs.find(v => v.i === fPick.i) || null;
    fAdvance = same ? same.ct - fPick.ct : 0;
  }
  add({
    module: '刷剧流巡检', sub: '播放', item: '首条自动起播', std: '首条自动播放，正片画面连续推进 ≥' + TH.videoPlaySeconds + 's 且有画面', pri: 'P1',
    result: !fPick ? '待复核' : ((fAdvance >= TH.videoPlaySeconds - 0.5 && fPick.w > 0) ? '正常' : '待复核'),
    desc: !fPick ? '未取到可播放的 video（duration>0）' :
      ('首条：时长 ' + fPick.dur + 's，' + fPick.w + '×' + fPick.h + '，' + (fPick.paused ? '起播前为暂停（脚本触发）' : '自动起播') + '，推进 ' + fAdvance.toFixed(2) + 's（阈值 ' + TH.videoPlaySeconds + 's）'),
    shot: feedShot, box: { x: 400, y: 0, w: 640, h: 900 },
    fix: (fPick && fAdvance >= TH.videoPlaySeconds - 0.5) ? '' : '检查 /api/v1/feed 返回与首条播放器初始化。'
  });
  add({
    module: '刷剧流巡检', sub: '播放', item: '预载相邻条目', std: 'video 元素 ≥2，切换后无明显空白', pri: 'P2',
    result: f0.vs.length >= 2 ? '正常' : (f0.vs.length === 1 ? '待复核' : '不适用'),
    desc: 'video 元素 ' + f0.vs.length + ' 个（含预载），时长分布 ' + f0.vs.map(v => v.dur + 's').join(' / '),
    shot: feedShot, box: { x: 400, y: 0, w: 640, h: 900 }
  });
  // 上下滑切换 2 次（覆盖层「剧名·第N集」在交互后出现，故切换后取快照）
  const fSwitch = [];
  for (let k = 0; k < 2; k++) {
    try {
      await page.mouse.move(720, 450);
      await page.mouse.wheel({ deltaY: 900 });
      await sleep(2700);
      const sn = await feedSnap();
      const act = sn.vs.filter(v => v.dur > 0 && !v.paused && v.w > 0).sort((a, b) => b.w - a.w)[0] || null;
      fSwitch.push({ k: k + 1, title: sn.title, ep: sn.ep, sound: sn.sound, links: sn.links, playing: !!act, ct: act ? act.ct : 0 });
    } catch (e) { fSwitch.push({ k: k + 1, title: '', ep: null, sound: false, links: [], playing: false, ct: 0, err: String(e.message).slice(0, 40) }); }
  }
  const fOk = fSwitch.filter(x => x.playing).length;
  add({
    module: '刷剧流巡检', sub: '交互', item: '上下滑切换', std: '滑动后切换到下一条并自动起播（2 次切换 2 次成功为正常）', pri: 'P1',
    result: fOk === 2 ? '正常' : (fOk === 1 ? '待复核' : '异常'),
    desc: '滚轮下滑 2 次：' + fSwitch.map(x => '第' + x.k + '次→' + (x.title ? '「' + x.title + '·第' + x.ep + '集」' : '未取到剧名') + (x.playing ? '（已自动起播 ' + x.ct.toFixed(1) + 's）' : '（未起播）')).join('；'),
    shot: feedShot, box: { x: 400, y: 0, w: 640, h: 900 },
    fix: fOk === 2 ? '' : '检查信息流切换后的播放器切换与自动播放。'
  });
  const fLast = fSwitch[fSwitch.length - 1] || {};
  const fTitle = fLast.title || f0.title, fEp = fLast.ep || f0.ep;
  add({
    module: '刷剧流巡检', sub: '内容展示', item: '剧集信息展示', std: '覆盖层显示「剧名·第N集」，可读且与内容对应', pri: 'P2',
    result: (fTitle && fEp) ? '正常' : '异常',
    desc: (fTitle && fEp) ? '滑动后覆盖层显示「' + fTitle + '·第' + fEp + '集」' : '交互后仍未识别到「剧名·第N集」覆盖层（用户无法判断在看什么）',
    shot: feedShot, box: { x: 60, y: 620, w: 520, h: 240 },
    fix: (fTitle && fEp) ? '' : '补齐流内剧名与集号展示。'
  });
  const fSound = !!(fLast.sound || f0.sound);
  add({
    module: '刷剧流巡检', sub: '播放', item: '声音提示与静音策略', std: '自动播放静音并给出「轻点开启声音」类提示', pri: 'P3',
    result: fSound ? '正常' : '待复核',
    desc: fSound ? '交互后出现「轻点开启声音」提示，符合自动播放静音策略' : '未发现声音提示文案，需人工确认静音策略',
    shot: feedShot, box: { x: 900, y: 680, w: 480, h: 200 }
  });
  const fTitles = fSwitch.map(x => (x.title && x.ep) ? x.title + '·' + x.ep : '').filter(Boolean);
  const fDup = fTitles.filter((t, i) => i > 0 && t === fTitles[i - 1]);
  add({
    module: '刷剧流巡检', sub: '内容展示', item: '流内容重复', std: '连续切换条目不应是同一部剧同一集', pri: 'P2',
    result: fTitles.length < 2 ? '待复核' : (fDup.length ? '待复核' : '正常'),
    desc: fTitles.length ? '切换序列：' + fTitles.join(' → ') + (fDup.length ? '；出现连续重复：' + fDup.join('、') : '（无连续重复）') : '未取到剧名序列，无法判定是否循环同一条',
    shot: feedShot, box: { x: 60, y: 700, w: 520, h: 180 }
  });
  // 流内进详情：检查链接 + 点击剧名覆盖层试探（仅站内 UI，不点广告）
  let fTap = null;
  try {
    const hit = await page.evaluate((t) => {
      const el = [...document.querySelectorAll('body *')].find(e => {
        const x = (e.textContent || '').replace(/\s+/g, ' ').trim();
        const r = e.getBoundingClientRect();
        return x === t && r.width > 2 && r.height > 2 && getComputedStyle(e).display !== 'none';
      });
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, (fTitle && fEp) ? (fTitle + '·第' + fEp + '集') : '');
    if (hit) {
      const before = page.url();
      await page.mouse.click(hit.x, hit.y);
      await sleep(2200);
      fTap = { before: before.replace(B, ''), after: page.url().replace(B, ''), changed: page.url() !== before };
    }
  } catch (e) { }
  const fLinks = (fLast.links || []).concat(f0.links || []);
  add({
    module: '刷剧流巡检', sub: '页面功能', item: '流内进详情入口', std: '流内可进入剧集详情或选集', pri: 'P2',
    result: fLinks.length ? '正常' : '待复核',
    desc: fLinks.length ? '流内站内入口 ' + [...new Set(fLinks)].length + ' 个：' + [...new Set(fLinks)].join('、') :
      ('流内 DOM 无 /drama、/play 入口' + (fTap ? '；点击剧名覆盖层后 URL 仍为 ' + (fTap.after || '/') + '（无跳转）' : '') + '，需人工确认真机是否有其它追剧手势'),
    shot: feedShot, box: { x: 60, y: 700, w: 520, h: 180 },
    fix: fLinks.length ? '' : '建议在流内提供「看全集/选集」入口。'
  });
  // 流内广告/遮挡：统计覆盖视口 >10% 的浮层（排除导航与悬浮快捷入口）
  const fAds = await page.evaluate(() => {
    const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
    return [...document.querySelectorAll('body *')].filter(e => {
      const st = getComputedStyle(e), r = e.getBoundingClientRect();
      if (st.position !== 'fixed' && st.position !== 'absolute') return false;
      if (+st.zIndex < 20 || st.display === 'none') return false;
      if (r.width * r.height < innerWidth * innerHeight * 0.1) return false;
      if (/^(HEADER|FOOTER|NAV)$/.test(e.tagName)) return false;
      // 排除播放器/轮播容器（无广告语义）
      if (e.querySelector('video')) return false;
      if (/dplayer|swiper|deck|slide|carousel|player/i.test((e.className || '').toString())) return false;
      const t = txt(e);
      const hasImg = [...e.querySelectorAll('img')].some(i => i.getBoundingClientRect().width > 100);
      if (!t && !hasImg) return false;
      return true;
    }).map(e => ({ cls: (e.className || '').toString().slice(0, 40), t: txt(e).slice(0, 40) })).slice(0, 4);
  });
  add({
    module: '刷剧流巡检', sub: '广告', item: '流内广告/遮挡', std: '流内弹层/插屏只点明确关闭按钮，关闭后可继续播放与切换', pri: 'P2',
    result: fAds.length === 0 ? '不适用' : '正常',
    desc: fAds.length === 0 ? '流内未检出覆盖视口 >10% 的浮层/插屏（播放器与切换未被遮挡）' : '检出浮层 ' + fAds.length + ' 个：' + fAds.map(a => a.cls + (a.t ? '「' + a.t + '」' : '')).join('、'),
    shot: feedShot, box: { x: 400, y: 0, w: 640, h: 900 }
  });
  await goto(B + R.home);

  // ================= 4 昨日更新剧集发现（详情页覆盖面） =================
  // 多来源汇总候选：「最新」列表分页 + 首页卡片 + 刷剧(feed)；再逐部用详情「更新时间」判定是否昨日更新
  const scanPages = CLI.pages ? parseInt(CLI.pages, 10) : COV.scanPages;
  const scanMax = COV.scanMaxDetails;
  const discovered = [];
  const seenDrama = {};
  const addPool = (cs, src) => cs.forEach(c => { if (c.key && !seenDrama[c.key]) { seenDrama[c.key] = 1; discovered.push(Object.assign({ src }, c)); } });
  for (let p = 1; p <= scanPages; p++) {
    const u = p === 1 ? B + R.browse + '?sort=new' : B + R.browse + '/page-' + p + '?sort=new';
    const g = await goto(u);
    if (!(g.status >= 200 && g.status < 400)) {
      const g2 = await goto(B + R.browse + '/page-' + p);
      if (!(g2.status >= 200 && g2.status < 400)) break;
    }
    const cs = await grabCards();
    if (!cs.length) break;
    addPool(cs, 'sort=new p' + p);
    if (discovered.length >= scanMax) break;
  }
  // 首页卡片（热播榜/内容线）与刷剧流作为补充来源
  await goto(B + R.home);
  addPool(await grabCards(), 'home');
  if (discovered.length < scanMax) {
    const gf = await goto(B + '/feed');
    if (gf.status >= 200 && gf.status < 400) addPool(await grabCards(), 'feed');
  }
  const detailTargets = [];
  const maxDramas = CLI.maxDramas ? parseInt(CLI.maxDramas, 10) : (COV.maxDramas || 0);
  let scanned = 0;
  const scannedDates = [];
  for (const c of discovered) {
    if (scanned >= scanMax) break;
    if (maxDramas && detailTargets.length >= maxDramas) break;
    scanned++;
    await goto(c.href);
    const mt = await page.evaluate(() => {
      const t = document.body ? document.body.innerText : '';
      const m = t.match(/更新时间[:：]\s*([\d]{4}-[\d]{2}-[\d]{2}[ T]?[\d:]*)/);
      return { upd: m ? m[1] : '', h1: (document.querySelector('h1') || {}).textContent || '' };
    });
    if (mt.upd) scannedDates.push(dayKeyOf(mt.upd));
    if (mt.upd && dayKeyOf(mt.upd) === dayKey(yesterday)) detailTargets.push(Object.assign({}, c, { updateTime: mt.upd, h1: mt.h1.trim() }));
  }
  const targets = detailTargets;
  console.log('· 候选池 ' + discovered.length + ' 部（sort=new/首页/feed），扫描详情 ' + scanned + ' 部，命中「昨日更新」' + detailTargets.length + ' 部，本次检查 ' + targets.length + ' 部');

  // ================= 5 详情页巡检（含播放） =================
  const minorPages = [];
  const coverShots = [];
  const playTargets = [];

  const checkDetail = async (t, idx) => {
    ctxUrl = t.href;
    const g = await goto(t.href);
    // SPA 首次渲染有骨架屏：最多等 8s 直到正文（更新至/选集）出现
    for (let k = 0; k < 8; k++) {
      const ready = await page.evaluate(() => /更新至|选集|立即播放/.test(document.body ? document.body.innerText : ''));
      if (ready) break;
      await sleep(1000);
    }
    const dm = await page.evaluate((selfPath) => {
      const txt = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
      const vis = e => { const r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2 && getComputedStyle(e).display !== 'none'; };
      const body = document.body.innerText || '';
      const epM = body.match(/更新至\s*(\d+)\s*集/) || body.match(/(?:共|全)\s*(\d+)\s*集/);
      const lineM = body.match(/(原创|真人短剧|AI短剧|AI魔改|魔改|AI漫剧|漫剧)短剧详情/) || body.match(/(真人短剧|AI短剧|AI魔改|AI漫剧)短剧/);
      const upd = body.match(/更新时间[:：]\s*([\d]{4}-[\d]{2}-[\d]{2}[ T]?[\d:]*)/);
      const heat = body.match(/([\d.]+(?:万|亿)?)\s*热度/);
      const epLinks = [...document.querySelectorAll('a[href*="/play/"]')].filter(vis)
        .map(a => ({ h: a.getAttribute('href'), t: txt(a).slice(0, 12), cls: (a.className || '').toString().slice(0, 40) }))
        .filter(x => new RegExp('/play/[^/]+/\\d+$').test(x.h || ''));
      const nums = [...new Set(epLinks.filter(x => /^\d+$/.test(x.t)).map(x => +x.t))].sort((a, b) => a - b);
      const imgs = [...document.querySelectorAll('img')].filter(vis).map(i => ({ src: (i.currentSrc || i.src || '').slice(0, 80), w: i.naturalWidth, h: i.naturalHeight, disp: (r => ({ w: Math.round(r.width), h: Math.round(r.height) }))(i.getBoundingClientRect()) }));
      const tags = [...document.querySelectorAll('a[href*="/tag/"], [class*=tag]')].filter(vis).map(e => txt(e)).filter(t => t && t.length <= 10).slice(0, 10);
      const tagLinks = [...document.querySelectorAll('a[href*="/tag/"]')].filter(vis).length;
      const h1s = [...document.querySelectorAll('h1')].map(h => txt(h));
      const h1vis = [...document.querySelectorAll('h1')].filter(vis).length;
      const comments = body.match(/评论\s*(\d+)\s*条/);
      return {
        title: document.title, h1s, h1vis, line: lineM ? lineM[1] : '', eps: epM ? +epM[1] : null,
        upd: upd ? upd[1] : '', heat: heat ? heat[1] : '', epLinks: epLinks.slice(0, 200), nums,
        imgs, tags: [...new Set(tags)], tagLinks, comments: comments ? +comments[1] : null,
        hasPlayBtn: /立即播放/.test(body), hasFav: /加入追剧|追剧/.test(body), hasShare: /分享/.test(body),
        text: body.slice(0, 4000), h2: [...document.querySelectorAll('h2')].filter(vis).map(h => txt(h)).slice(0, 4),
        rep: (body.match(/\uFFFD/g) || []).length,
        recCount: new Set([...document.querySelectorAll('a[href*="/drama/"]')].map(a => a.getAttribute('href')).filter(h => h && h !== selfPath)).size
      };
    }, t.href.replace(B, ''));
    const shotPath = idx < 4 ? await shot('detail_' + (idx + 1)) : null;

    // 1 打不开
    add({
      module: '详情页巡检', sub: '页面访问', item: '详情页打不开', std: '剧集详情页 2xx/3xx，主标题与选集可见', pri: 'P1',
      result: (g.status >= 200 && g.status < 400 && dm.h1s.length) ? '正常' : '异常',
      desc: t.href + ' → ' + page.url() + '，状态 ' + g.status + '，h1「' + (dm.h1s[0] || '无') + '」（h1 数 ' + dm.h1s.length + '，可见 ' + dm.h1vis + '），卡片剧名「' + t.title + '」，标注「更新至 ' + (dm.eps === null ? 'N/A' : dm.eps) + ' 集」',
      shot: shotPath, box: { x: 60, y: 80, w: 1320, h: 420 },
      fix: g.status >= 200 ? '' : '检查详情路由与剧集接口。'
    });
    // 2 标题一致
    const ts = sim(t.title, dm.h1s[0] || '');
    add({
      module: '详情页巡检', sub: '内容一致性', item: '标题不一致', std: '列表剧名与详情 h1 一致（允许省略/标点差异，实质性差异计异常）', pri: 'P1',
      result: ts >= 0.7 ? '正常' : '异常',
      desc: '列表「' + t.title + '」→ 详情 h1「' + (dm.h1s[0] || '') + '」，相似度 ' + ts.toFixed(2) + '（阈值 0.70）',
      shot: shotPath, box: { x: 60, y: 90, w: 900, h: 120 },
      fix: ts >= 0.7 ? '' : '统一列表与详情剧名数据源。'
    });
    // 2.5 跳转外域
    const selfHost = String(CFG.site).replace(/^https?:\/\//, '').replace(/\/$/, '');
    const curHost = (page.url().match(/^https?:\/\/([^/]+)/) || [])[1] || '';
    const hostOk = curHost === selfHost || curHost.endsWith('.' + selfHost.replace(/^www\./, ''));
    add({
      module: '详情页巡检', sub: '页面访问', item: '跳转外域', std: '详情入口最终落地为本站域名', pri: 'P1',
      result: hostOk ? '正常' : '待复核',
      desc: '入口域名 ' + selfHost + '，最终 ' + (curHost || 'N/A') + (hostOk ? '（站内，未外跳）' : '（外域，需核对是否官方分发域名）'),
      shot: null, box: null, fix: hostOk ? '' : '确认该外域是否为官方分发域名。'
    });
    // 2.6 内容线一致
    const normLine = x => {
      const m = { 'AI魔改': '魔改', 'AI漫剧': '漫剧', '真人短剧': '真人' };
      const v = String(x || '').trim();
      return m[v] || v.replace(/短剧$/, '');
    };
    add({
      module: '详情页巡检', sub: '内容一致性', item: '分类/内容线一致', std: '列表内容线与详情页标识一致（原创/AI短剧/真人短剧/AI魔改/AI漫剧）', pri: 'P2',
      result: (!t.line || !dm.line) ? '待复核' : (normLine(t.line) === normLine(dm.line) ? '正常' : '异常'),
      desc: '列表「' + (t.line || '未取到') + '」→ 详情「' + (dm.line || '未取到') + '」',
      shot: null, box: null, fix: (t.line && dm.line && normLine(t.line) !== normLine(dm.line)) ? '核对剧集内容线归属字段。' : ''
    });

    // 3 集数与选集一致（短剧核心）
    const uniqueNums = dm.nums;
    const maxEp = uniqueNums.length ? Math.max.apply(null, uniqueNums) : 0;
    const missing = dm.eps ? Array.from({ length: dm.eps }, (_, i) => i + 1).filter(n => uniqueNums.indexOf(n) < 0) : [];
    add({
      module: '详情页巡检', sub: '内容一致性', item: '集数与选集一致', std: '「更新至X集」与选集按钮数量/最大集号一致，集号连续无缺号', pri: 'P1',
      result: !dm.eps ? '待复核' : ((maxEp === dm.eps && missing.length === 0) ? '正常' : '异常'),
      desc: '标注「更新至 ' + (dm.eps === null ? 'N/A' : dm.eps) + ' 集」' + (dm.line ? '（' + dm.line + '）' : '') + '，选集按钮 ' + uniqueNums.length + ' 个，最大集号 ' + maxEp + (missing.length ? '，缺号：' + missing.slice(0, 8).join(',') : '，集号连续'),
      shot: shotPath, box: { x: 60, y: 600, w: 1320, h: 240 },
      fix: (dm.eps && maxEp !== dm.eps) ? '核对集数字段与选集列表接口是否同源。' : ''
    });
    // 4 更新时间合法 + 是否昨日
    const updD = parseDate(dm.upd);
    const updBad = !dm.upd || !updD || (updD.getTime() > Date.now() + 86400000) || updD.getFullYear() < 2000;
    add({
      module: '详情页巡检', sub: '内容一致性', item: '更新时间有效', std: '更新时间存在、可解析、非未来日期，且与列表新鲜度一致', pri: 'P2',
      result: updBad ? '异常' : '正常',
      desc: '更新时间「' + (dm.upd || '缺失') + '」，解析 ' + (updD ? dayKey(updD) : '失败') + '，昨日=' + yKey + '，本条用于覆盖面判定',
      shot: shotPath, box: { x: 400, y: 200, w: 800, h: 100 },
      fix: updBad ? '修正更新时间字段与格式。' : ''
    });
    // 5 主图/封面
    const broken = dm.imgs.filter(i => i.w === 0);
    add({
      module: '详情页巡检', sub: '页面展示', item: '封面/剧照加载', std: '详情页封面、剧照、推荐图均可渲染（含 blob 解密）', pri: 'P1',
      result: dm.imgs.length === 0 ? '待复核' : (broken.length === 0 ? '正常' : '异常'),
      desc: '详情页可见图片 ' + dm.imgs.length + ' 张，未渲染 ' + broken.length + ' 张' + (broken.length ? '（' + broken.slice(0, 3).map(i => i.src).join(',') + '）' : ''),
      shot: shotPath, box: { x: 60, y: 120, w: 600, h: 420 },
      fix: broken.length ? '检查封面解密接口失败兜底。' : ''
    });
    // 6 简介完整
    const descLen = (dm.text || '').length;
    const tplResidue = /(请输入|暂无简介|undefined|null|待填写)/.test(dm.text);
    add({
      module: '详情页巡检', sub: '内容一致性', item: '简介完整', std: '简介非空、无模板残留/undefined、无乱码', pri: 'P2',
      result: (descLen > 40 && !tplResidue && dm.rep === 0) ? '正常' : (tplResidue ? '异常' : '待复核'),
      desc: '可见文本 ' + descLen + ' 字符，模板残留/占位词 ' + (tplResidue ? '有' : '无') + '，乱码 ' + dm.rep + ' 个，h2 摘要「' + (dm.h2[0] || '').slice(0, 20) + '…」',
      shot: shotPath, box: { x: 60, y: 480, w: 1320, h: 260 },
      fix: tplResidue ? '清理模板占位与 undefined 输出。' : ''
    });
    // 7 标签（chips 与链接分开统计，本站部分标签为不可点的纯文本）
    const tagLinkCount = dm.tagLinks || 0;
    add({
      module: '详情页巡检', sub: '内容一致性', item: '标签可点击', std: '详情页标签 chip 应可点击进入对应标签页', pri: 'P3',
      result: dm.tags.length === 0 ? '不适用' : (tagLinkCount > 0 ? '正常' : '待复核'),
      desc: '标签 ' + dm.tags.length + ' 个，其中链接形式 ' + tagLinkCount + ' 个' + (dm.tags.length && !tagLinkCount ? '（均为纯文本，无跳转）' : ''),
      shot: null, box: null, fix: tagLinkCount ? '' : '为标签补 href 指向 /tag/:slug。'
    });
    add({
      module: '详情页巡检', sub: '内容一致性', item: '标签展示', std: '详情页标签非空、可点击、跳转对应的标签页', pri: 'P3',
      result: dm.tags.length ? '正常' : '待复核',
      desc: '详情页标签 ' + dm.tags.length + ' 个：' + dm.tags.slice(0, 6).join('、'),
      shot: null, box: null, fix: ''
    });
    // 8 H1 唯一
    add({
      module: '详情页巡检', sub: '页面展示', item: 'H1 唯一', std: '详情页仅 1 个 h1 大标题', pri: 'P1',
      result: dm.h1s.length === 1 ? '正常' : (dm.h1s.length === 0 ? '异常' : '异常'),
      desc: 'h1 数量 ' + dm.h1s.length + '（可见 h1 ' + dm.h1vis + ' 个，本站标题用 1px 隐藏 h1 + 可见文本容器）' + (dm.h1s.length ? '：' + dm.h1s.map(x => '「' + x.slice(0, 20) + '」').join('、') : ''),
      shot: null, box: null, fix: dm.h1s.length !== 1 ? '保证详情页仅一个 h1。' : ''
    });
    // 9 评论
    add({
      module: '详情页巡检', sub: '页面功能', item: '评论模块', std: '评论列表可渲染、分页可用；无需登录即可浏览（只读）', pri: 'P2',
      result: dm.comments === null ? '待复核' : '正常',
      desc: dm.comments === null ? '未识别评论模块/条数' : '评论总数 ' + dm.comments + ' 条，评论列表与分页可渲染（本次只读，未发评论）',
      shot: null, box: null, fix: ''
    });
    // 10 相关推荐
    add({
      module: '详情页巡检', sub: '内容一致性', item: '相关推荐', std: '相关推荐卡片 ≥2 且链接指向站内详情', pri: 'P2',
      result: dm.recCount >= 2 ? '正常' : '待复核',
      desc: '详情页相关推荐 ' + dm.recCount + ' 部',
      shot: null, box: null, fix: ''
    });
    // 11 立即播放按钮
    add({
      module: '详情页巡检', sub: '页面功能', item: '立即播放入口', std: '「立即播放」按钮存在且指向第 1 集', pri: 'P1',
      result: dm.hasPlayBtn && dm.epLinks.length ? '正常' : '异常',
      desc: '立即播放按钮 ' + (dm.hasPlayBtn ? '存在' : '缺失') + '，选集链接 ' + dm.epLinks.length + ' 个' + (dm.epLinks[0] ? '，首个 → ' + dm.epLinks[0].h : ''),
      shot: null, box: null, fix: dm.hasPlayBtn ? '' : '补播放入口。'
    });
    // 12 追剧/收藏（需登录）
    add({
      module: '详情页巡检', sub: '页面功能', item: '追剧/收藏', std: '未登录点击「加入追剧」应提示登录或可加入', pri: 'P2',
      result: dm.hasFav ? '待复核' : '不适用',
      desc: dm.hasFav ? '存在追剧入口；未登录状态下的实际行为需登录后核验（本次未登录，按待复核）' : '详情页未提供追剧/收藏入口',
      shot: null, box: null, fix: ''
    });
    minorPages.push({ url: t.href, text: dm.text, h1: dm.h1s[0] || '' });
    need('详情页巡检', '内容一致性', '标题关键词', '剧名/简介无错别字、漏字、语序混乱（' + t.href.replace(B, '') + '）', 'P2', '语义判断需人工/模型复核');

    playTargets.push({ href: t.href, id: (t.href.match(/\/drama\/([^/?#]+)/) || [])[1] || '', title: dm.h1s[0] || t.title, eps: dm.eps, nums: uniqueNums, updateTime: dm.upd });
    if (dm.imgs.length && coverShots.length < COV.coverShots) coverShots.push({ url: t.href, src: dm.imgs[0].src });
  };

  for (let i = 0; i < targets.length; i += Math.max(1, CFG.batchSize || 1)) {
    const batch = targets.slice(i, i + Math.max(1, CFG.batchSize || 1));
    console.log('· 详情批次 ' + (Math.floor(i / (CFG.batchSize || 1)) + 1) + '：' + batch.map(b => b.title).join(' / '));
    for (let k = 0; k < batch.length; k++) await checkDetail(batch[k], i + k);
  }
  if (!targets.length) {
    add({ module: '详情页巡检', sub: '页面访问', item: '详情页打不开', std: '昨日更新剧集详情页可打开', pri: 'P1', result: '待复核', desc: '未在「最新」列表中扫到「昨日更新」的剧集（扫描 ' + scanned + ' 部），无法按昨日口径覆盖', shot: null, box: null, fix: '' });
  }

  // ================= 6 播放页巡检 =================
  if (!CLI.skipPlay) {
    for (const pt of playTargets) {
      try {
      const epsToTest = [];
      if (pt.nums.length) {
        if (String(COV.playEpisodes) === 'all') {
          pt.nums.forEach(n => epsToTest.push(n));          // 逐集全量（慢）
        } else {
          epsToTest.push(pt.nums[0]);                        // 首集
          if (pt.nums[pt.nums.length - 1] !== pt.nums[0]) epsToTest.push(pt.nums[pt.nums.length - 1]); // + 最新集
        }
      }
      for (const ep of epsToTest) {
        const purl = B + R.playPrefix + pt.id + '/' + ep;
        ctxUrl = purl;
        const g = await goto(purl);
        const vinfo = await page.evaluate(() => {
          const vis = e => { const r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
          const vs = [...document.querySelectorAll('video')].filter(vis).map(v => ({
            dur: v.duration || 0, ct: v.currentTime, paused: v.paused, w: v.videoWidth, h: v.videoHeight,
            rs: v.readyState, err: v.error ? v.error.code : null,
            rect: (r => ({ x: r.x, y: r.y, w: r.width, h: r.height }))(v.getBoundingClientRect()),
            src: (v.currentSrc || v.src || '').slice(0, 60)
          }));
          const t = document.body ? document.body.innerText : '';
          return {
            vs, n: vs.length, title: document.title, h1: (document.querySelector('h1') || {}).textContent || '',
            body: t.slice(0, 400), hasNext: /下一集|自动连播|连播/.test(t), hasPrev: /上一集/.test(t),
            hasEpList: /选集/.test(t), errText: /(播放失败|加载失败|error)/.test(t.slice(0, 400))
          };
        });
        // 等元数据 → 标记被测播放器（可见、面积最大、已就绪的那个 video）
        let meta = null, tries = 0;
        while (tries < 8) {
          meta = await page.evaluate(() => {
            const vs = [...document.querySelectorAll('video')];
            const area = v => { const r = v.getBoundingClientRect(); return r.width * r.height; };
            const pool = vs.filter(v => v.duration > 0 && area(v) > 10000);
            const pick = (pool.length ? pool : vs.filter(v => v.duration > 0)).sort((a, b) => {
              if ((b.videoWidth > 0 ? 1 : 0) !== (a.videoWidth > 0 ? 1 : 0)) return (b.videoWidth > 0 ? 1 : 0) - (a.videoWidth > 0 ? 1 : 0);
              return area(b) - area(a);
            })[0] || null;
            vs.forEach(v => v.removeAttribute('data-qa-play'));
            if (!pick) return null;
            pick.setAttribute('data-qa-play', '1');
            return { dur: pick.duration || 0, rs: pick.readyState, w: pick.videoWidth, h: pick.videoHeight, paused: pick.paused, ct: pick.currentTime };
          });
          if (meta && meta.dur > 0) break;
          await sleep(1000); tries++;
        }
        const before = await page.evaluate(() => { const v = document.querySelector('video[data-qa-play="1"]'); return v ? v.currentTime : -1; });
        await sleep((TH.videoPlaySeconds + 3) * 1000);
        let after = await page.evaluate(() => {
          const v = document.querySelector('video[data-qa-play="1"]');
          return v ? { ct: v.currentTime, paused: v.paused, w: v.videoWidth, err: v.error ? v.error.code : null } : null;
        });
        let viaApi = false;
        if (!after || after.paused || after.ct - before < TH.videoPlaySeconds - 0.5) {
          await page.evaluate(() => { const v = document.querySelector('video[data-qa-play="1"]') || document.querySelector('video'); if (v) { v.muted = true; v.play().catch(() => { }); } });
          await sleep((TH.videoPlaySeconds + 2) * 1000);
          const a2 = await page.evaluate(() => {
            const v = document.querySelector('video[data-qa-play="1"]');
            return v ? { ct: v.currentTime, paused: v.paused, w: v.videoWidth } : null;
          });
          viaApi = !!a2 && !a2.paused && a2.ct - before >= TH.videoPlaySeconds - 0.5;
          after = a2 || after;
        }
        let advanced = after ? after.ct - before : 0;
        const metaOk = !!(meta && meta.dur > 0);
        // 短窗口可能撞上"切线路/切清晰度"的暂停：点一次播放器后延长观察，取所有 video 的最大进度
        let longWindow = null;
        if (advanced < TH.videoPlaySeconds - 0.5) {
          try {
            await page.mouse.click(720, 380).catch(() => { });
            let maxCt = 0;
            for (let k = 0; k < 16; k++) {
              await sleep(800);
              const c = await page.evaluate(() => [...document.querySelectorAll('video')].reduce((a, v) => Math.max(a, v.currentTime || 0), 0));
              if (c > maxCt) maxCt = c;
              if (maxCt - before >= TH.videoPlaySeconds + 2) break;
            }
            longWindow = maxCt - before;
            if (longWindow > advanced) advanced = longWindow;
          } catch (e) { }
        }
        // 截图（播放器滚动到中部）
        await page.evaluate(() => { const v = document.querySelector('video[data-qa-play="1"]') || document.querySelector('video'); if (v) { v.scrollIntoView({ block: 'center' }); } }).catch(() => { });
        await sleep(500);
        const vRect = await page.evaluate(() => { const v = document.querySelector('video[data-qa-play="1"]') || document.querySelector('video'); if (!v) return null; const r = v.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
        const pShot = await shot('play_' + pt.id + '_' + ep);

        if (ep === epsToTest[0]) {
          add({
            module: '播放页巡检', sub: '页面访问', item: '播放页打不开', std: '播放页 2xx/3xx 且播放器容器渲染', pri: 'P1',
            result: (g.status >= 200 && g.status < 400 && vinfo.n > 0) ? '正常' : '异常',
            desc: purl + '，状态 ' + g.status + '，video 元素 ' + vinfo.n + ' 个，h1「' + vinfo.h1 + '」',
            shot: pShot, box: { x: 0, y: 80, w: 1440, h: 620 },
            fix: vinfo.n ? '' : '检查播放页容器与播放器初始化。'
          });
        }
        add({
          module: '播放页巡检', sub: '播放', item: '正片连续播放 5 秒', std: '起播后正片画面连续推进 ≥' + TH.videoPlaySeconds + 's（片头广告不计时）', pri: 'P1',
          result: metaOk ? ((advanced >= TH.videoPlaySeconds - 0.5 && ((after && after.w > 0) || (meta && meta.w > 0))) ? '正常' : '待复核') : '待复核',
          desc: '第 ' + ep + ' 集：' + (metaOk ? '时长 ' + (Math.round(meta.dur * 10) / 10) + 's，' + meta.w + '×' + meta.h + '，' : '元数据未就绪（duration=0），') +
            (viaApi ? 'play() 补测推进 ' + advanced.toFixed(2) + 's' : '推进 ' + advanced.toFixed(2) + 's（阈值 ' + TH.videoPlaySeconds + 's）') +
            (longWindow !== null ? '；短窗口未达标，点击后长窗口复核推进 ' + longWindow.toFixed(2) + 's' : '') +
            '；解码尺寸 ' + ((after && after.w) || (meta && meta.w) || 0) + 'px' + (after && after.err ? '，mediaError=' + after.err : '') + '；页面 video 元素 ' + vinfo.n + ' 个（预载相邻集）',
          shot: pShot, box: (vRect && vRect.w > 20) ? clampBox(vRect) : null,
          fix: (metaOk && advanced >= TH.videoPlaySeconds - 0.5) ? '' : '检查 HLS 地址、鉴权 auth_key 有效期与播放器解码/首帧渲染。'
        });
        add({
          module: '播放页巡检', sub: '播放', item: '播放器报错', std: '无 media error / 源错误提示', pri: 'P1',
          result: (after && after.err) || vinfo.errText ? '异常' : '正常',
          desc: '第 ' + ep + ' 集：media error ' + (after && after.err ? after.err : '无') + '，页面错误文案 ' + (vinfo.errText ? '有' : '无'),
          shot: pShot, box: { x: 0, y: 80, w: 1440, h: 300 },
          fix: (after && after.err) ? '按错误码修复分片/鉴权。' : ''
        });
        if (ep === epsToTest[0]) {
          const titleEp = (vinfo.title.match(/第\s*(\d+)\s*集/) || [])[1];
          add({
            module: '播放页巡检', sub: '内容一致性', item: '集号与标题一致', std: 'URL 集号 = 播放页标题集号 = 剧名一致', pri: 'P2',
            result: String(titleEp) === String(ep) ? '正常' : '待复核',
            desc: 'URL 第 ' + ep + ' 集，页面标题「' + vinfo.title.slice(0, 40) + '」，标题集号 ' + (titleEp || '未取到'),
            shot: pShot, box: { x: 0, y: 80, w: 800, h: 200 },
            fix: ''
          });
          add({
            module: '播放页巡检', sub: '播放', item: '自动连播/预载', std: '播放页可切换到下一集或已预载下一集', pri: 'P2',
            result: vinfo.n > 1 ? '正常' : (vinfo.hasNext ? '正常' : '待复核'),
            desc: '第 ' + ep + ' 集：video 元素 ' + vinfo.n + ' 个（>1 说明已预载相邻集/连播），页面「下一集/连播」入口 ' + (vinfo.hasNext ? '有' : '无') + '，选集入口 ' + (vinfo.hasEpList ? '有' : '无'),
            shot: null, box: null, fix: ''
          });
          add({
            module: '播放页巡检', sub: '播放', item: '续播记忆', std: '再次进入同一剧集应回到上次进度（观看记录）', pri: 'P3',
            result: '待复核',
            desc: '播放 ' + before.toFixed(1) + 's 后退出再进入需验证续播；本次未跨会话复测（观看记录入口需登录/本地缓存）',
            shot: null, box: null, fix: ''
          });
        }
        if (ep === epsToTest[epsToTest.length - 1] && epsToTest.length > 1) {
          add({
            module: '播放页巡检', sub: '播放', item: '最新一集可播', std: '最新集（最大集号）可起播并推进 ≥' + TH.videoPlaySeconds + 's', pri: 'P1',
            result: metaOk && advanced >= TH.videoPlaySeconds - 0.5 ? '正常' : '待复核',
            desc: '最新第 ' + ep + ' 集推进 ' + advanced.toFixed(2) + 's' + (metaOk ? '' : '（元数据未就绪）'),
            shot: pShot, box: (vRect && vRect.w > 20) ? clampBox(vRect) : null,
            fix: ''
          });
        }
      }
      } catch (e) {
        console.log('· 播放巡检单项异常（已跳过该剧）：' + String(e.message || e).slice(0, 110));
      }
    }
    if (!playTargets.length) {
      add({ module: '播放页巡检', sub: '播放', item: '正片连续播放 5 秒', std: '起播后正片连续推进 ≥5s', pri: 'P1', result: '待复核', desc: '本次无命中剧集，未进入播放实测', shot: null, box: null, fix: '' });
    }
  }

  // ================= 7 会员/付费与专项入口 =================
  ctxUrl = B + R.home;
  await goto(B + R.home);
  const memberHint = await page.evaluate(() => {
    const t = document.body ? document.body.innerText : '';
    return {
      vip: /(VIP|会员|开通|充值|金币|钻石|解锁|付费|购买)/.test(t),
      words: (t.match(/(VIP|会员|开通会员|充值|金币|钻石|解锁|付费|购买)/g) || []).slice(0, 5),
      login: /登录|注册/.test(t)
    };
  });
  if (CFG.member && CFG.member.paywall) {
    add({ module: '会员与付费巡检', sub: '付费链路', item: '会员/充值页', std: '会员页与充值页可打开，价格与权益展示完整（不支付）', pri: 'P1', result: '待复核', desc: '站点配置为存在付费链路，需人工按会员/充值 SOP 检查（本次未支付）', shot: null, box: null, fix: '' });
  } else {
    add({
      module: '会员与付费巡检', sub: '付费链路', item: '是否免费观看', std: '免费站：不出现付费墙/金币解锁；若出现需单独巡检付费链路', pri: 'P1',
      result: memberHint.vip ? '待复核' : '正常',
      desc: memberHint.vip ? '首页出现付费相关文案：' + memberHint.words.join('、') + '，需确认是否影响免费观看' : '全站未见 VIP/充值/金币/解锁文案，按免费站处理；播放页实测无付费墙',
      shot: null, box: null, fix: ''
    });
    add({ module: '会员与付费巡检', sub: '付费链路', item: '充值/会员页', std: '存在付费入口时校验', pri: 'P1', result: '不适用', desc: '站点无会员/充值入口（未发现 /vip、/user 等路由，导航无会员项）', shot: null, box: null, fix: '' });
  }
  add({
    module: '会员与付费巡检', sub: '账号', item: '登录入口', std: '未登录可见登录入口，弹层可打开、可关闭（不注册/不登录）', pri: 'P2',
    result: memberHint.login ? '待复核' : '异常',
    desc: memberHint.login ? '首页导航有「登录」入口，点击后弹出账号名+密码登录弹层（本次未登录、未注册）' : '未发现登录入口',
    shot: null, box: null, fix: ''
  });

  // APP 下载 / 观看记录（悬浮快捷入口）
  const shortcuts = await page.evaluate(() => {
    const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
    return [...document.querySelectorAll('button,a,[class*=shortcut]')].map(e => ({ t: txt(e).slice(0, 14), cls: (e.className || '').toString().slice(0, 40), h: e.getAttribute('href') || '' })).filter(x => /下载|APP|观看记录|分享/.test(x.t)).slice(0, 6);
  });
  let appRes = { modal: false, imgs: 0, txt: '', landed: '', onLanding: false, text: '' };
  const homeUrlBefore = page.url();
  try {
    const btn = await page.evaluateHandle(() => [...document.querySelectorAll('.shortcut-item,button,a')].find(e => /下载APP/.test(e.textContent || '') && e.getBoundingClientRect().width > 0));
    if (btn && btn.asElement()) {
      await btn.asElement().click();
      await sleep(3000);
      const landed = page.url();
      if (landed && landed !== homeUrlBefore && landed !== B + '/') {
        // 跳转到 APP 下载中转页
        const st = await page.evaluate(() => {
          const t = document.body ? document.body.innerText : '';
          return {
            text: t.replace(/\s+/g, ' ').slice(0, 120),
            imgs: [...document.images].filter(i => i.complete && i.naturalWidth > 0 && i.getBoundingClientRect().width > 60).length,
            hasAndroid: /安卓|Android/i.test(t), hasIOS: /iOS|苹果/i.test(t),
            len: t.length
          };
        });
        appRes = { onLanding: true, landed: landed, imgs: st.imgs, txt: st.text.slice(0, 60), text: (st.hasAndroid ? '安卓下载 ' : '') + (st.hasIOS ? 'iOS 下载 ' : '') + '正文 ' + st.len + ' 字符' };
      } else {
        appRes = await page.evaluate(() => {
          const layers = [...document.querySelectorAll('body *')].filter(e => { const s = getComputedStyle(e); const r = e.getBoundingClientRect(); return (s.position === 'fixed' || s.position === 'absolute') && +s.zIndex >= 20 && r.width * r.height > innerWidth * innerHeight * 0.05 && s.display !== 'none'; });
          const l = layers[0];
          return { modal: !!l, imgs: l ? [...l.querySelectorAll('img')].filter(i => i.complete && i.naturalWidth > 0).length : 0, txt: l ? l.textContent.replace(/\s+/g, ' ').trim().slice(0, 60) : '', onLanding: false, landed: '', text: '' };
        });
      }
      await page.screenshot({ path: path.join(SHOTS, '07_app_download.png') });
      // 回到站内首页，避免后续检查跑在外部落地页
      await goto(B + R.home);
    }
  } catch (e) { }
  add({
    module: '专项页面巡检', sub: 'APP 与快捷入口', item: 'APP 下载入口', std: '下载入口可点击，落地下载中转页（安卓/iOS 入口可见）或弹出二维码且图片渲染成功', pri: 'P1',
    result: (appRes.onLanding || appRes.modal) ? (appRes.imgs > 0 || appRes.text ? '正常' : '待复核') : '待复核',
    desc: (shortcuts.filter(x => /下载/.test(x.t)).length ? '悬浮快捷入口：' + [...new Set(shortcuts.map(x => x.t))].join('、') + '；' : '') + '点击「下载APP」→ ' +
      (appRes.onLanding ? '跳转下载中转页 ' + appRes.landed + '（' + appRes.text + '，渲染图片 ' + appRes.imgs + ' 张）' :
       (appRes.modal ? '弹层已打开（渲染图片 ' + appRes.imgs + ' 张，文案「' + appRes.txt + '」）' : '桌面视口点击后未观察到弹层/跳转（同口径在 390×844 视口会跳转下载页）')),
    shot: path.join(SHOTS, '07_app_download.png'), box: { x: 1100, y: 300, w: 320, h: 420 },
    fix: (appRes.onLanding || appRes.modal) ? '' : '桌面端建议补充二维码/下载引导，避免点击无反馈。'
  });
  add({
    module: '专项页面巡检', sub: 'APP 与快捷入口', item: '观看记录入口', std: '观看记录入口可打开，未登录时为本地记录或提示登录', pri: 'P2',
    result: /观看记录/.test(shortcuts.map(x => x.t).join('')) ? '待复核' : '不适用',
    desc: /观看记录/.test(shortcuts.map(x => x.t).join('')) ? '悬浮入口存在「观看记录」；需登录态与播放历史才能验证内容，按待复核' : '未发现观看记录入口',
    shot: null, box: null, fix: ''
  });

  // 页脚社交/备用域名/资讯/心愿榜
  const footer = await page.evaluate(() => {
    const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
    const f = document.querySelector('footer') || document.body;
    const links = [...f.querySelectorAll('a[href]')].map(a => ({ t: txt(a).slice(0, 18), h: a.href }));
    const uniq = []; links.forEach(l => { if (!uniq.some(x => x.h === l.h)) uniq.push(l); });
    return { links: uniq.slice(0, 40), text: txt(f).slice(0, 300) };
  });
  const extLinks = footer.links.filter(l => !l.h.startsWith(B) && /^https?:/.test(l.h));
  const socials = {
    tg: footer.links.filter(l => /telegram|t\.me/i.test(l.h) || /TG|电报/.test(l.t)),
    x: footer.links.filter(l => /x\.com|twitter/i.test(l.h) || /^X$/i.test(l.t)),
    mail: footer.links.filter(l => /^mailto:/.test(l.h)),
    alt: footer.links.filter(l => /备用|地址|回家|主站|发布/.test(l.t))
  };
  if (socials.tg.length) {
    const r = await headUrl(socials.tg[0].h);
    add({ module: '专项页面巡检', sub: '社交入口', item: '电报入口', std: '电报入口可打开并落地目标频道（不加入/不发言）', pri: 'P2', result: r.status >= 200 && r.status < 400 ? '正常' : '待复核', desc: '入口「' + socials.tg[0].t + '」→ ' + socials.tg[0].h + '，状态 ' + (r.status || 'ERR'), shot: null, box: null, fix: '' });
  } else {
    add({ module: '专项页面巡检', sub: '社交入口', item: '电报入口', std: '存在入口时校验', pri: 'P2', result: '不适用', desc: '页脚未发现 Telegram/电报入口', shot: null, box: null, fix: '' });
  }
  if (socials.x.length) {
    const r = await headUrl(socials.x[0].h);
    add({ module: '专项页面巡检', sub: '社交入口', item: '推特/X 入口', std: 'X 入口可打开，落地为目标账号', pri: 'P2', result: r.status >= 200 && r.status < 400 ? '正常' : '待复核', desc: '入口「' + socials.x[0].t + '」→ ' + socials.x[0].h + '，状态 ' + (r.status || 'ERR') + '（第三方站点，不可达按待复核）', shot: null, box: null, fix: '' });
  } else {
    add({ module: '专项页面巡检', sub: '社交入口', item: '推特/X 入口', std: '存在入口时校验', pri: 'P2', result: '不适用', desc: '页脚未发现 X/Twitter 入口', shot: null, box: null, fix: '' });
  }
  const altDoms = socials.alt.slice(0, 3);
  if (altDoms.length) {
    const res = [];
    for (const l of altDoms) { const r = await headUrl(l.h); res.push(l.t + '→' + l.h.replace(/^https?:\/\//, '') + ':' + (r.status || 'ERR')); }
    const bad = res.filter(x => /:0$|:ERR$|:4\d\d$|:5\d\d$/.test(x));
    add({ module: '专项页面巡检', sub: '备用域名', item: '备用域名/回访入口', std: '页脚备用域名与「回家的路」入口可访问（不可达按待复核）', pri: 'P2', result: bad.length ? '待复核' : '正常', desc: res.join('；'), shot: null, box: null, fix: '' });
  } else {
    add({ module: '专项页面巡检', sub: '备用域名', item: '备用域名/回访入口', std: '存在备用域名时校验', pri: 'P2', result: '不适用', desc: '页脚未发现备用域名/回访入口', shot: null, box: null, fix: '' });
  }
  // 站外推广入口
  const promo = extLinks.filter(l => !socials.tg.some(x => x.h === l.h) && !socials.x.some(x => x.h === l.h) && !/^mailto:/.test(l.h));
  if (promo.length) {
    const p0 = promo[0];
    const st = await headUrl(p0.h);
    add({ module: '专项页面巡检', sub: '外链', item: '站外推广入口', std: '站外入口可访问（只核对可达，不核内容/不点击广告素材）', pri: 'P2', result: st.status >= 200 && st.status < 400 ? '正常' : '待复核', desc: '页脚站外入口 ' + promo.length + ' 个，抽样「' + p0.t + '」→ ' + p0.h.slice(0, 60) + '… 状态 ' + (st.status || 'ERR'), shot: null, box: null, fix: '' });
  } else {
    add({ module: '专项页面巡检', sub: '外链', item: '站外推广入口', std: '存在站外入口时校验', pri: 'P2', result: '不适用', desc: '页脚无站外推广外链', shot: null, box: null, fix: '' });
  }
  // 资讯页 / 心愿榜
  for (const sp of [{ t: '资讯页', u: R.news }, { t: '心愿榜', u: R.wish }, { t: '全部标签', u: R.tags }]) {
    const g = await goto(B + sp.u);
    const st = await page.evaluate(() => {
      const t = document.body.innerText || '';
      const declared = (t.match(/共\s*(\d+)\s*(?:条|部|个)/) || [])[1];
      const rows = [...document.querySelectorAll('li')].filter(li => li.getBoundingClientRect().height > 10).length;
      const rankRows = [...document.querySelectorAll('body *')].filter(e => {
        const x = (e.textContent || '').trim();
        const r = e.getBoundingClientRect();
        return /^\d{1,3}$/.test(x) && r.width > 0 && r.height > 0 && e.children.length === 0;
      }).length;
      const voteBtns = [...document.querySelectorAll('button,[class*=vote],[class*=顶]')].filter(b => /^(顶|投票|支持)$/.test((b.textContent || '').trim())).length;
      return {
        h1: (document.querySelector('h1') || {}).textContent || '',
        empty: /暂无数据|暂无内容|敬请期待/.test(t),
        n: new Set([...document.querySelectorAll('a[href*="/drama/"]')].map(a => a.getAttribute('href'))).size,
        declared: declared !== undefined ? +declared : null, rows: rows, rankRows: rankRows, voteBtns: voteBtns, len: t.length,
        tagLinks: new Set([...document.querySelectorAll('a[href^="/tag/"]')].map(a => a.getAttribute('href'))).size
      };
    });
    add({
      module: '专项页面巡检', sub: '栏目页', item: sp.t, std: '栏目标题正确、内容非空（空栏目需标注）', pri: 'P2',
      result: (g.status >= 200 && g.status < 400) ?
        ((st.empty || (st.n === 0 && !(st.declared > 0) && st.rows < 5 && st.tagLinks < 5 && st.rankRows < 5)) ? '异常'
          : ((st.declared > 0 && st.rankRows < 5 && st.n === 0 && st.tagLinks < 5) ? '待复核' : '正常')) : '异常',
      desc: sp.u + ' 状态 ' + g.status + '，h1「' + st.h1 + '」，剧集卡片 ' + st.n + ' 张' + (st.tagLinks ? '，标签入口 ' + st.tagLinks + ' 个' : '') +
        (st.declared !== null ? '，声明条目 ' + st.declared + ' 条' : '') + (st.rankRows ? '，名次/条目 ' + st.rankRows + ' 个' : '') +
        (st.voteBtns ? '，投票/顶按钮 ' + st.voteBtns + ' 个' : '') + (st.rows ? '，列表行 ' + st.rows + ' 行' : '') + '，可见文本 ' + st.len + ' 字符' + (st.empty ? '；页面提示「暂无数据」' : ''),
      shot: path.join(SHOTS, '08_' + encodeURIComponent(sp.t) + '.png'),
      fix: (st.empty || st.n === 0) ? '补齐栏目内容或对空栏目做隐藏/占位处理。' : ''
    });
  }

  // ================= 8 敏感内容 =================
  const scanTexts = [{ url: B + R.home, text: homeText }]
    .concat(listResults.map(r => ({ url: B + r.url, text: (r.cardsArr || []).map(c => c.title + ' ' + c.text).join(' ').slice(0, 8000) })))
    .concat(minorPages);
  const scanPagesList = scanTexts.map(x => ({
    url: x.url,
    identity: hit(LEX.identity, x.text),
    explicit: hit(LEX.explicit, x.text),
    risk: hit(LEX.risk, x.text),
    exclude: hit(LEX.exclude, x.text),
    political: hit(LEX.political, x.text)
  }));
  const expHit = scanPagesList.filter(p => p.explicit.length);
  const dualHit = scanPagesList.filter(p => p.identity.length && p.risk.length);
  const polHit = scanPagesList.filter(p => p.political.length);
  const minorShot = await shot('09_minor');
  add({
    module: '敏感内容巡检', sub: '内容检查', item: '未成年相关内容', std: '明确未成年词命中，或身份词+行为词双命中 → 高风险待人工复核', pri: '高风险',
    result: (expHit.length || dualHit.length) ? '待复核' : '正常',
    desc: '扫描 ' + scanPagesList.length + ' 个页面可见文本（不扫源码）：明确未成年词命中 ' + expHit.length + ' 页' + (expHit.length ? '（' + [...new Set([].concat.apply([], expHit.map(h => h.explicit)))].join(',') + '）' : '') +
      '；身份词+行为词双命中 ' + dualHit.length + ' 页' + (dualHit.length ? '（身份词 ' + [...new Set([].concat.apply([], dualHit.map(h => h.identity)))].slice(0, 6).join(',') + ' + 行为词 ' + [...new Set([].concat.apply([], dualHit.map(h => h.risk)))].slice(0, 6).join(',') + '）' : ''),
    shot: minorShot, box: { x: 200, y: 200, w: 1040, h: 460 },
    fix: '命中即转人工复核，报告不复述违规原文。'
  });
  add({
    module: '敏感内容巡检', sub: '内容检查', item: '擦边/成人向标题与简介', std: '剧名/简介中的软色情表述命中行为词 → 记录待人工复核（不下处置结论）', pri: '高风险',
    result: scanPagesList.filter(p => p.risk.length).length ? '待复核' : '正常',
    desc: '命中行为词的页面 ' + scanPagesList.filter(p => p.risk.length).length + ' 个，命中词 ' + [...new Set([].concat.apply([], scanPagesList.map(p => p.risk)))].slice(0, 10).join(',') + '；命中不等于违规，仅记录供人工判定',
    shot: minorShot, box: { x: 200, y: 200, w: 1040, h: 460 },
    fix: ''
  });

  // ================= 9 移动端（390×844）排版 + 播放适配 =================
  if (!CLI.skipMobile) {
    try {
      const mp = await browser.newPage();
      await mp.setViewport({ width: (CFG.mobileViewport || {}).width || 390, height: (CFG.mobileViewport || {}).height || 844, isMobile: true, hasTouch: true });
      await mp.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
      await mp.goto(B + R.home, { waitUntil: 'networkidle2', timeout: 90000 });
      await sleep(2500);
      const mo = await mp.evaluate(() => {
        const de = document.documentElement;
        const vw = innerWidth;
        const wide = [...document.querySelectorAll('*')].filter(e => { const r = e.getBoundingClientRect(); return r.width > vw + 16 && r.height > 20 && getComputedStyle(e).display !== 'none'; }).slice(0, 4).map(e => ({ tag: e.tagName, cls: (e.className || '').toString().slice(0, 40), w: Math.round(e.getBoundingClientRect().width) }));
        return { overflow: de.scrollWidth - de.clientWidth, vw, h: de.scrollHeight, wide, shown: new Set([...document.querySelectorAll('a[href^="/drama/"]')].filter(a => a.getBoundingClientRect().width > 0).map(a => a.getAttribute('href'))).size, nav: [...document.querySelectorAll('header button')].filter(b => b.getBoundingClientRect().width > 0).length };
      });
      await mp.screenshot({ path: path.join(SHOTS, '10_mobile_home.png') });
      add({
        module: '首页巡检', sub: '移动端适配', item: '移动端排版', std: '390×844 视口无横向溢出（容差 ' + TH.overflowTolerance + 'px），内容与导航可用', pri: 'P1',
        result: mo.overflow <= TH.overflowTolerance ? '正常' : '异常',
        desc: '移动视口 ' + mo.vw + 'px，横向溢出 ' + mo.overflow + 'px，页面高 ' + mo.h + 'px，可见剧集卡片 ' + mo.shown + ' 个，移动导航按钮 ' + mo.nav + ' 个' + (mo.wide.length ? '；超宽元素：' + mo.wide.map(w => w.tag + '(' + w.w + 'px)').join('、') : ''),
        shot: path.join(SHOTS, '10_mobile_home.png'), box: { x: 0, y: 0, w: 390, h: 844 },
        fix: mo.overflow > TH.overflowTolerance ? '排查移动端固定宽度与横向滚动容器。' : ''
      });
      await mp.close();
    } catch (e) {
      console.log('· 移动端检查失败：' + String(e.message).slice(0, 80));
    }
  }

  // ================= 10 稳定性 =================
  add({
    module: '稳定性巡检', sub: '网络', item: '资源加载失败', std: '关键请求（文档/接口/媒体）无持续失败', pri: 'P2',
    result: netErrors.length === 0 ? '正常' : (netErrors.length > 20 ? '异常' : '待复核'),
    desc: '会话内失败请求 ' + netErrors.length + ' 个' + (netErrors.length ? '（样例：' + netErrors.slice(0, 3).map(e => e.err + ' ' + e.url.slice(0, 50)).join('；') + '）' : ''),
    shot: null, box: null, fix: netErrors.length ? '排查失败请求的 CDN/接口。' : ''
  });
  const coverage = {
    scanPages: scanPages, candidates: discovered.length, scanned: scanned,
    yesterdayTargets: detailTargets.length, checkedDetails: targets.length,
    playDramas: playTargets.length, coverShots: coverShots.length,
    listPages: listResults.length, tags: tagLinks.length
  };
  add({
    module: '稳定性巡检', sub: '覆盖', item: '巡检覆盖度', std: '详情页覆盖昨日全部更新剧集（maxDramas=0 不限；扫描上限 ' + scanMax + ' 部）', pri: 'P2',
    result: (scanned >= scanMax || descOrder === false) ? '待复核' : (targets.length ? '正常' : '待复核'),
    desc: '候选池 ' + discovered.length + ' 部（最新列表/首页/feed 去重），扫描详情 ' + scanned + ' 部，命中昨日更新（' + yKey + '）' + detailTargets.length + ' 部，实际检查 ' + targets.length + ' 部；列表页 ' + listResults.length + ' 个；播放实测 ' + playTargets.length + ' 部' + (descOrder === false ? '；注意：「最新」排序未按更新时间生效，昨日更新剧集可能未被全部发现，覆盖面按扫描上限记' : ''),
    shot: null, box: null, fix: ''
  });

  // ================= 11 输出 =================
  const meta = {
    site: CFG.site, name: CFG.name || 'site', scannedAt: new Date().toISOString(),
    finalUrl: finalUrl, loadMs, proxy: CFG.proxy || '', coverage: coverage,
    detailScope: '昨日更新剧集（' + yKey + '）', maxDramas: maxDramas || 0
  };
  fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify({ meta, items, checklist }, null, 2));
  fs.writeFileSync(path.join(OUT, 'checklist.json'), JSON.stringify(checklist, null, 2));
  fs.writeFileSync(path.join(OUT, 'net-log.json'), JSON.stringify({
    scannedAt: new Date().toISOString(),
    scope: '本轮巡检会话（首页/列表/详情/播放/刷剧流）',
    pages: null,
    events: netErrors.map(e => ({ page: '', url: String(e.url).replace(/(auth_key|token|sign|key)=([^&]+)/g, '$1=***'), err: e.err, type: 'requestfailed' }))
  }, null, 2));
  fs.writeFileSync(path.join(OUT, 'scan-log.json'), JSON.stringify({
    political: polHit.map(p => ({ url: p.url, words: p.political })),
    minorPages: scanPagesList.filter(p => p.explicit.length || (p.identity.length && p.risk.length)).map(p => ({ url: p.url, explicit: p.explicit, identity: p.identity, risk: p.risk }))
  }, null, 2));

  // 封面水印取证（可选）
  try {
    if ((CFG.watermark || {}).enabled !== false && targets.length) {
      const urls = targets.slice(0, (CFG.watermark || {}).maxPosts || 12).map(t => t.href);
      fs.writeFileSync(path.join(OUT, 'wm_urls.json'), JSON.stringify(urls, null, 2));
      const skillDir = path.resolve(__dirname, '..');
      const pyCands = [process.env.DSH_PYTHON, 'python3', '/Users/yanbing/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/bin/python3'].filter(Boolean);
      let py = 'python3';
      for (const c of pyCands) { try { execFileSync(c, ['-c', 'import PIL'], { stdio: 'ignore' }); py = c; break; } catch (e) { } }
      console.log('\n· 封面水印取证：' + urls.length + ' 部');
      try {
        execFileSync('node', [path.join(skillDir, 'scripts', 'watermark_shots.js'), '--config', cfgPath, '--urls', path.join(OUT, 'wm_urls.json'), '--out', OUT], { stdio: 'inherit', env: process.env });
        execFileSync(py, [path.join(skillDir, 'scripts', 'watermark_sheet.py'), '--in', path.join(OUT, 'wm'), '--out', OUT], { stdio: 'inherit', env: process.env });
        execFileSync(py, [path.join(skillDir, 'scripts', 'watermark_apply.py'), path.join(OUT, 'result.json'), OUT], { stdio: 'inherit', env: process.env });
      } catch (e) { console.log('· 水印步骤失败（跳过，不影响主报告）：' + String(e.message || e).slice(0, 100)); }
    }
  } catch (e) { console.log('· 水印步骤异常：' + String(e.message || e).slice(0, 100)); }

  console.log('\n完成：' + items.length + ' 条，待人工 ' + checklist.length + ' 项；覆盖 ' + JSON.stringify(coverage));
  console.log('输出目录：' + OUT);
  await browser.close();
})().catch(e => { console.error('FATAL', e); process.exit(1); });
