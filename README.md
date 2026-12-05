# duanju-qa · 短剧站巡检 Skill

![ci](https://github.com/ZXCj1/duanju-qa/actions/workflows/ci.yml/badge.svg)
![license](https://img.shields.io/badge/license-MIT-blue)

面向**短剧/微短剧站点**的自动化质量巡检套件：按 SOP 跑首页、列表、剧集详情、播放、刷剧流、搜索、会员/入口、敏感内容，产出「四态结论 + 红框标注」的 Excel 明细与截图包。

判定核心是短剧站真正会出事的地方：**「更新至X集」与选集是否一致、集号是否连续、每集是否真能起播**。

## 目录

```
duanju-qa-skill/
├── SKILL.md                    # 主 SOP（何时用 / 输入 / 强制要求 / 12 步流程 / 四态 / 优先级）
├── config.example.json         # 通用模板（复制为 config.json 后按站修改）
├── rules/
│   ├── home.md                 # 首页 16 项 + 分类入口
│   ├── listing.md              # 分类/内容线/标签/榜单/筛选/排序/分页 22 项
│   ├── feed.md                 # 刷剧流（竖滑信息流）9 项
│   ├── detail.md               # 剧集详情 18 项 + 封面水印
│   ├── play.md                 # 播放页 12 项（5 秒实测 / 集号 / 连播 / 续播）
│   ├── search.md               # 站内搜索 3 项
│   ├── membership.md           # 会员付费/账号/APP/社交/备用域名/栏目页 12 项
│   ├── minor.md                # 敏感内容（未成年 + 擦边统计 + 政治仅记录）
│   ├── ads.md                  # 广告遮挡与素材质量
│   ├── exclusion.md            # 误报排除（加密图/blob、双 DOM、多 video…）
│   └── screenshots.md          # 截图与标注规范
├── templates/
│   ├── checklist.md            # 105 个巡检项总表（模块/判断标准/优先级）
│   └── report-columns.md       # 报告 10 列字段与写法
└── scripts/
    ├── run.js                  # 采集器（result/checklist/scan-log/net-log + 截图）
    ├── patch_shots.js          # 补图：异常/待复核缺图条目补全屏图 + 红框
    ├── report.py               # 生成 xlsx + 截图文件夹 + zip
    ├── watermark_shots.js      # 封面/剧照水印取证（元素截图）
    ├── watermark_sheet.py      # 四角拼图 + 水印候选（颜色签名机检）
    └── watermark_apply.py      # 水印结论合并回 result.json
```

## 环境要求

| 依赖 | 版本 / 说明 | Windows | macOS | Linux |
|---|---|---|---|---|
| Node.js | ≥ 18 | `winget install OpenJS.NodeJS.LTS` | `brew install node` | `apt install nodejs npm` |
| 浏览器 | Chrome / Chromium / Edge 任一 | 自动探测 `Program Files`、`%LOCALAPPDATA%`，找不到回退 Edge | 自动探测 `/Applications` | 自动探测 `/usr/bin/google-chrome`、`chromium` |
| Python | ≥ 3.9 + `openpyxl` + `pillow`（出 Excel 用） | `py -3 -m pip install openpyxl pillow` | `pip3 install openpyxl pillow` | `pip3 install openpyxl pillow` |

> 浏览器路径不用手填：`config.chrome` 留空即自动探测；也可填绝对路径或设环境变量 `CHROME_PATH`。

## 快速开始

```bash
# 1 依赖（只需 puppeteer-core）
npm i puppeteer-core

# 2 配置
cp config.example.json config.json
#   改 site / name / proxy（直连不通时填代理）/ selectors

# 3 采集（默认：昨日更新剧集全量 + 每部首集/最新集播放实测）
node scripts/run.js --config config.json

# 4 补图（异常/待复核缺截图的兜底）
node scripts/patch_shots.js --config config.json --input output/result.json

# 5 出表
python3 scripts/report.py --input output/result.json --out output
```

产物：

- `output/<站点>_短剧站巡检明细_<日期>.xlsx`：结论汇总 / 巡检明细 / 敏感内容命中 / 资源加载失败
- `output/<站点>巡检截图_<日期>/`：仅异常与待复核，一图一条（红框 + 标注）+ `索引.csv` + zip
- `output/result.json`、`checklist.json`（人工复核项）、`scan-log.json`（敏感词命中）、`net-log.json`（失败请求 + 复验）
- `output/wm/`（封面水印取证）、`watermark_candidates.json`

## Windows 快速开始（PowerShell）

```powershell
git clone https://github.com/ZXCj1/duanju-qa.git
cd duanju-qa

npm i puppeteer-core
py -3 -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install openpyxl pillow

copy config.example.json config.json
#   编辑 config.json：site / name / proxy（chrome 留空即可）

node scripts\run.js --config config.json
node scripts\patch_shots.js --config config.json --input output\result.json
python scripts\report.py --input output\result.json --out output
```

Windows 已处理：浏览器自动探测（含 Edge 兜底）、空设备 `NUL`、字体自动探测 `msyh.ttc`/`simhei.ttf`/`simsun.ttc`、截图文件名非法字符与结尾点/空格清理、控制台 UTF-8 输出。

## 常用参数

| 参数 | 作用 |
|---|---|
| `--pages N` | 扫描「最新」列表前 N 页（默认取 `coverage.scanPages`） |
| `--max-dramas N` | 只检查前 N 部命中「昨日更新」的剧（冒烟用） |
| `--skip-play` | 跳过播放实测 |
| `--skip-mobile` | 跳过 390×844 移动端检查 |

覆盖面在 `config.json` 的 `coverage` 里调：

| 键 | 说明 |
|---|---|
| `details` | `yesterday-updated`（默认）按详情页「更新时间」判定昨日更新 |
| `scanMaxDetails` | 最多扫描多少部详情（默认 60） |
| `playEpisodes` | `first-last`（默认，首集+最新集）或 `all`（逐集全量） |
| `tagsMax` | 标签页抽样数 |
| `maxDramas` | `0` = 不限 |

## 与图文站 SOP 的关键差异

| 维度 | 图文站 | 短剧站（本 Skill） |
|---|---|---|
| 核心对象 | 文章 | 剧集（剧名/集数/选集/播放） |
| 一致性检查 | 列表标题 vs 详情标题 | **「更新至X集」vs 选集数量与集号连续性** |
| 媒体实测 | 内嵌视频 5 秒 | 首集 + 最新集 5 秒（可逐集）、集号一致、连播预载、无画面判待复核 |
| 播放器 | 单个 `video` | 多 `video`（预载相邻集），取可见/面积最大/已解码，且**全程测同一元素** |
| 图片 | 懒加载、`data-src` | **加密图 `/_img/<base64>` → blob，按 `naturalWidth` 判成功** |
| DOM | 单副本 | **桌面/H5 双副本，隐藏副本不计入分母** |
| 分类 | `/category/` | 内容线（原创/AI/真人/魔改/漫剧）+ `/tag/:slug` + 榜单 |
| 信息流 | 无 | **刷剧流 `/feed`：竖滑全屏、上下滑切换、剧名·第N集** |
| 商业化 | 广告位 | 广告 + 免费/付费判定 + APP 下载中转页 |

## 设计要点（踩过的坑）

- **播放判定要长窗口**：播放器起播 1–2 秒常因切线路/切清晰度暂停，`currentTime` 归零但 `videoWidth>0`。短窗口会大量假阴性 → 点一次播放器 + 观察 12s 以上，取所有 `video` 的最大进度再判。
- **requestfailed ≠ 资源不可达**：失败请求需逐条复验（状态码 / Content-Length / 实收字节），区分「环境阻断」「浏览器中止重试」「真的传输截断」。
- **非列表页不能按卡片数判空**：`/feed` 无卡片、`/wish` 是文本榜单、`/news` 可能真是空态，需按页面形态分别判。
- **免费站不虚构付费问题**：无 VIP/充值/解锁即按免费站处理，付费项记「不适用」。
- **敏感内容只记录命中词与位置**，不复述剧名/简介原文；政治词仅写 `scan-log.json`。

## 判定四态

`正常` / `异常` / `待复核` / `不适用`。禁止把「检测失败」写成异常、把「没测」写成通过、用 P3 包装证据不足。完整规则见 `SKILL.md` 与 `rules/`。

## 适用范围

任意短剧站（Nuxt/Vue + Vant + Tailwind 类 SPA 最常见），换站主要改 `config.json` 的 `routes` / `selectors` / `thresholds` / `coverage` / `minor`。

不适用：纯代码审计、纯 SEO 建议、渗透测试、批量爬取内容。

## CI

`.github/workflows/ci.yml` 在每次 push / PR 时执行：

- `node --check` 校验全部 `scripts/*.js`
- `py_compile` 校验全部 `scripts/*.py`
- `*.json` 可解析性校验
- 结构检查：必需文件存在、`rules/*.md` ≥10、清单条目 ≥100
- 敏感文件守门：`config.json` / `output/` / `node_modules/` 不得入库

## License

[MIT](LICENSE) © 2026 ZXCj1
