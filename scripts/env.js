'use strict';
/**
 * 跨平台环境适配：Chrome 可执行文件探测、空设备路径
 * 供 run.js / patch_shots.js / watermark_shots.js 共用
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

function chromeCandidates(platform) {
  platform = platform || process.platform;
  if (platform === 'win32') {
    const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env['LOCALAPPDATA'] || path.join(os.homedir(), 'AppData', 'Local');
    const W = path.win32.join;
    return [
      W(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      W(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      W(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      W(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      W(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    ];
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    ];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium'
  ];
}

/** 按 配置值 → CHROME_PATH → PUPPETEER_EXECUTABLE_PATH → 平台常见路径 顺序探测 */
function resolveChrome(configured) {
  const tried = [];
  const push = p => { if (p && !tried.includes(p)) tried.push(p); };
  push(configured);
  push(process.env.CHROME_PATH);
  push(process.env.PUPPETEER_EXECUTABLE_PATH);
  chromeCandidates().forEach(push);
  for (const p of tried) {
    try {
      if (fs.existsSync(p)) return { path: p, tried };
    } catch (e) { /* ignore */ }
  }
  return { path: '', tried };
}

/** 启动浏览器；找不到时给可执行的报错提示 */
function launchOptions(cfg, extraArgs) {
  const r = resolveChrome(cfg && cfg.chrome);
  if (!r.path) {
    const hint = process.platform === 'win32'
      ? 'Windows 请安装 Chrome/Edge，或在 config.json 里填 "chrome": "C:\\\\Program Files\\\\Google\\\\Chrome\\\\Application\\\\chrome.exe"'
      : process.platform === 'darwin'
        ? 'macOS 请安装 Google Chrome，或在 config.json 里填 "chrome" 路径'
        : 'Linux 请安装 google-chrome/chromium，或设置环境变量 CHROME_PATH';
    throw new Error('未找到可用的 Chrome/Chromium。已尝试：\n  ' + r.tried.join('\n  ') + '\n' + hint);
  }
  return {
    executablePath: r.path,
    headless: 'new',
    args: (extraArgs || []).concat(['--no-sandbox', '--disable-dev-shm-usage', '--mute-audio']),
    defaultViewport: (cfg && cfg.viewport) || { width: 1440, height: 900 }
  };
}

function devNullFor(platform) {
  return (platform || process.platform) === 'win32' ? 'NUL' : '/dev/null';
}

module.exports = {
  resolveChrome,
  launchOptions,
  chromeCandidates,
  devNullFor,
  devNull: devNullFor(),
  isWindows: process.platform === 'win32'
};
