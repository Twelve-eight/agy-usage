# agy-usage — Antigravity 本地消耗趋势分析看板

零外部依赖的 **Google Antigravity (AGY)** 本地消耗与性能分析看板。基于 Node.js 内置 `node:sqlite` + 原生 Canvas，以**严格只读**方式解析本机 Antigravity 会话数据库（`~/.gemini/antigravity/conversations/*.db` 与 `conversation_summaries.db`），无需轮询打点即可还原每一次 LLM 调用的 Token、等效花费、5 小时滑动窗口、缓存命中率、TTFT 与上下文膨胀曲线。

> **Zero dependencies · Read-only · 100% Local · Supports Dark / Light theme**

---

## 🤖 给 AI Agent 的执行与教学指南 / For AI Agents Teaching Humans

如果你是一个正在阅读本仓库、准备帮人类用户安装并教会对方使用 `agy-usage` 的 AI Agent（例如 Antigravity、Claude Code、Codex、Cursor、Gemini CLI 等），请按以下顺序引导用户——**不要一股脑倾倒所有参数，先跑通、再用对方自己的真实数据解释核心面板**。

### Step 0：先核对环境与安全边界（给用户一颗定心丸）
运行以下命令确认环境，并用通俗语言向用户复述 3 点事实：
1. **绝对本地且只读**：只读取 `~/.gemini/antigravity/` 下的 SQLite（`{ readOnly: true }`），不修改 Antigravity 任何文件，不联网、无遥测。
2. **零第三方依赖**：不需要 `npm install`，直接用 Node.js 内置 `node:sqlite`。
3. **缓存留在本地**：首次运行会生成 `./cache/index.sqlite` 加速后续刷新（已在 `.gitignore` 中排除，不会泄露会话数据）。

```bash
node -v
# 需要 Node.js >= 24（直接内置 node:sqlite）
# 如果是 Node.js 22.5 ~ 23.x，启动命令需加 --experimental-sqlite

# 检查 Antigravity 默认会话目录是否存在（Windows PowerShell）
Test-Path "$env:USERPROFILE\.gemini\antigravity\conversations"
# macOS / Linux
ls -la ~/.gemini/antigravity/conversations | head
```

> **提示给 Agent**：如果用户的 `conversations` 目录不在默认位置（例如多账号、便携版或自定义数据目录），启动时加上 `--dir <你的目录路径>`。如果用户使用 Windows，提醒其检查是否有环境变量要求把缓存放到指定盘符（可配合 `--cache-dir <目录>`）。

### Step 1：先跑 CLI 快照，帮用户看懂“第一眼数字”
首次运行会在 `./cache/index.sqlite` 建立增量索引（通常数秒内完成；后续刷新只重扫有变化的 `.db` / `.db-wal`）：

```bash
node server.mjs --cli --range 7d
# Node 22.5 ~ 23.x 用户改为：
# node --experimental-sqlite server.mjs --cli --range 7d
```

**请用用户的真实输出，向 TA 解释这 4 个指标：**
- **Cost（API 等价花费）**：按 `pricing.json` 折算的等效 API 美元成本，**不是订阅账单实际扣费**，用来横向对比“哪个模型 / 哪段工作流 / 哪个会话最烧额度”。
- **main / sub（主会话 vs 子代理）**：自动通过 `root_cascade_id` 把主对话和它派发的所有子代理归并，一眼看出是不是子代理悄悄烧掉了大头额度。
- **5h window（5 小时滑动窗口）**：统计“最近 5 小时累计等效花费”，方便对照 Antigravity 的 5 小时额度池消耗节奏。
- **cacheRead & hit%（缓存命中率）**：越高通常越省输入成本；如果命中率异常低，提醒用户检查是否频繁切换模型/上下文或开启过多短会话。
- **Unpriced models**：如果输出末尾出现 `Unpriced models: ...`，告诉用户这只是 `pricing.json` 里还没收录该模型名，接下来带 TA 补一条单价即可。

### Step 2：启动可视化 Web 看板
```bash
node server.mjs --port 3439
# 然后让用户在浏览器打开 http://127.0.0.1:3439
```
Windows 用户也可以直接用仓库自带的启动器：
- `start-agy-usage.cmd`：双击启动服务并在默认浏览器打开。
- `launch-desktop.vbs`：无控制台窗口后台启动，并用 Edge/Chrome `--app` 独立桌面窗口模式打开（图标 `agy-usage.ico`）。

> **提示给 Agent**：如果本机 `3439` 端口已被占用，直接改用 `--port 3440`（不要擅自杀掉用户原有进程）。如果用户希望常驻后台，先问清再启动，并告知按 `Ctrl+C` 或停止对应 Node 进程即可退出。

### Step 3：带用户逛一遍看板的 5 个核心视角
当网页打开后，引导用户依次体验这 5 件事：
1. **右上角筛选与主题切换**：切换 `今日 / 24h / 3天 / 7天 / 30天 / 全部`、`按小时 / 按天`、`主会话 + 子代理`，右上角月亮/太阳图标可切换深色/浅色主题。
2. **消耗与性能时间序列**：在主图右上角切换 `花费 ($)` / `In + Out` / `Cache Read` / `调用次数` / `TTFT (s)` / `峰值上下文`，鼠标悬停柱体或折线看精确明细。
3. **5 小时滑动窗口曲线 + 24×7 热力图**：看自己哪几个小时段最容易打满 5h 额度峰值（虚线标注周期峰值）。
4. **按模型拆解 & 按思考档位拆解**：**点击任意模型行**可直接交叉筛选全盘图表；再次点击取消筛选。若有分段定价模型（`effectiveSchedule`），顶部会出现可点击的时段标签。
5. **根会话消耗排行 → 点击下钻**：
   - 支持按**总花费 / 主子调用 / In+Out / Cache Read / 峰值上下文 / 最近活跃**排序，也支持搜标题/ID/工作区。
   - **点开花费最高的那个会话**，给用户展示弹窗里的双曲线图（蓝色面积 = 上下文膨胀，琥珀色线 = TTFT 首字延迟，紫点 = 子代理调用）。**教会用户一个实用判断**：当上下文一路飙升且 TTFT 变慢、每轮成本越来越陡时，就是该开启新会话或做上下文压缩（`/compact`）的信号。

### Step 4：教用户自定义 `pricing.json`（无需重扫数据库）
`pricing.json` 的单位是 **USD / 1,000,000 tokens**。保存后**直接在网页点「刷新」或重新拉取数据即可按新单价重算**，无需删除或重扫 `cache/index.sqlite`。

最小示例：
```json
{
  "models": {
    "my-model-name": {
      "input": 2.0,
      "output": 10.0,
      "cache_read": 0.1,
      "cache_write": 0.0
    },
    "promo-model": {
      "input": 2.0,
      "output": 10.0,
      "cache_read": 0.1,
      "cache_write": 0.0,
      "periodKey": "promo",
      "periodLabel": "Promo $2/$10",
      "effectiveSchedule": [
        {
          "from": "2026-12-01T00:00:00Z",
          "input": 4.0,
          "output": 20.0,
          "cache_read": 0.2,
          "cache_write": 0.0,
          "periodKey": "standard",
          "periodLabel": "Standard $4/$20"
        }
      ]
    }
  },
  "prefixFallbacks": [
    { "prefix": "my-model", "input": 2.0, "output": 10.0, "cache_read": 0.1, "cache_write": 0.0 }
  ]
}
```
- `models` 做精确匹配（自动兼容大小写、`models/` 前缀与括号后缀归一化）。
- `prefixFallbacks` 在精确匹配未命中时按前缀兜底。
- `effectiveSchedule` 按每次调用的真实时间戳（UTC ISO-8601）自动切换费率区间。

### Step 5：常见排查清单（给 Agent 速查）
| 现象 | 原因 | 解决方法 |
|---|---|---|
| `Cannot find module 'node:sqlite'` | Node 版本过低 | 升级至 Node 24+，或 Node 22.5–23.x 加 `--experimental-sqlite` |
| 看板全空 / `0` 次调用 | 会话目录路径不对或暂无 `.db` | 用 `--dir <路径>` 指定包含 `conversations/` 的目录 |
| 提示端口被占用 (`EADDRINUSE`) | 3439 已有进程监听 | 换端口 `--port 3440`，或打开已有的 `http://127.0.0.1:3439` |
| 想彻底重建缓存 | 索引版本变更或怀疑缓存陈旧 | 停掉服务后删除 `./cache/index.sqlite*`，重新启动即全量重扫 |
| 某个模型显示“未定价” | `pricing.json` 未收录该模型 | 把终端/表格里显示的模型名加到 `pricing.json` 的 `models` 中 |
| 想导出给 Excel / 其他工具 | 需要离线分析 | 点击右上角 **导出 CSV**，或请求 `/api/export.csv?range=30d` |

> **请 Agent 注意**：不要在未经用户确认的情况下修改用户的 Antigravity 源数据库、不要删除用户的 `~/.gemini/antigravity/` 文件、不要把 `./cache/` 目录提交到任何 Git 仓库。

---

## 👤 人类快速开始 / Quick Start

```bash
git clone https://github.com/Twelve-eight/agy-usage.git
cd agy-usage

# 1. 终端快速查看最近 7 天消耗
node server.mjs --cli --range 7d

# 2. 启动本地 Web 看板（默认 http://127.0.0.1:3439）
node server.mjs --port 3439
```

或者直接把本仓库地址丢给你的 AI Agent，说一句：
> “帮我看看 `agy-usage` 的 README，检查环境、帮我跑起来，并用我自己的数据教我怎么看。”

---

## 配额周期速查（Web 可视化 + Agent 脚本同源）

对照 Antigravity 原生 **Usage** 面板里的 `Resets in ...` 与 `XX% left`（区分 **Gemini Models** / **Claude & GPT Models**、**5h 周期** / **周配额 7d**），本仓库提供同一套底层计算模块（`quota.mjs`），**人类可在网页端一键测算，AI Agent 可直接走脚本或 HTTP API**：

- **人类（网页端）**：打开看板后，在 KPI 卡片下方的 **「配额周期速查」** 面板中：
  1. 可直接点预设按钮：`Gemini · 5h` / `Gemini · 周配额` / `Claude/GPT · 5h` / `Claude/GPT · 周配额` / `全部 · 5h`。
  2. 或照抄面板上的 **重置倒计时**（如 `3d 5h`、`48m`、`6d 6h`）和 **剩余 %**（如 `24`），点击 **测算配额**（也可切到「自定义起止」填任意时间段）。
  3. 界面会展示已用进度条、周期起止窗口、主/子代理花费拆分、模型明细、**线性估算的 100% 满池容量**（仅供参考），以及可点击下钻的 Top 会话；点击 **复制 Agent 命令** 即可把等价 CLI 命令丢给 Agent。
- **AI Agent（脚本 / API）**：
```bash
# 不带参数：同时速查 Gemini 与 Claude/GPT 近 5h 和近 7d 消耗
node quota.mjs

# 对照 Antigravity Usage 面板（加 --json 便于 Agent 直接解析）
node quota.mjs --resets-in "3d 5h" --left 24 --group gemini --json
node quota.mjs --resets-in "48m"   --left 87 --group gemini --json
node quota.mjs --resets-in "6d 6h" --left 92 --group cg     --json

# 任意自定义起止窗口（本地时间）
node quota.mjs --since "2026-12-16 23:20" --until "2026-12-23 23:20" --group gemini --json
```
- `--group` 支持 `all` / `gemini` / `claude-gpt`（简写 `cg`）/ `other`。
- `--resets-in` 不传 `--period` 时，剩余 `<= 5h` 自动按 **5h 周期**反推起点，`> 5h` 自动按 **7d 周配额**反推起点。
- 也可直接调用 `GET /api/quota?group=gemini&resetsIn=3d%205h&left=24&top=5`（与 `node quota.mjs --json` 返回结构一致）。

---

## 核心特性

- **逐次调用级精度**：只读解析 `gen_metadata` 与 `steps` 表中的 Protobuf 二进制字段，提取秒级时间戳、`in` / `out`（含 `thinking` vs `visible` 拆分）/ `cache_read` / `cache_write`、模型与思考档位（High / XHigh / Medium）、TTFT 首字延迟、吐字速度（tok/s）、上下文大小与 `root_cascade_id`（主会话 / 子代理归属）。
- **增量 SQLite 索引**：缓存保存在 `./cache/index.sqlite`，按 `.db` 与 `.db-wal` 的 `mtime` + `size` 增量刷新，通常 < 150ms。
- **零依赖现代看板**：
  - 深色 / 浅色双主题切换（`localStorage` 记忆偏好）
  - KPI bento 卡片（内嵌主/子代理占比条、5h 窗口相对峰值条、缓存命中进度条）
  - 时间序列主图（圆角渐变柱 / 面积折线切换 + 悬停高亮与十字参考）
  - 5 小时滑动窗口趋势图（带周期峰值参考虚线）+ 24×7 活跃热力图（自动跟随系统本地时区）
  - 按模型 / 思考档位拆解（带占比微条、交叉筛选、分段定价标签）
  - 可排序可搜索的根会话排行 + 会话详情弹窗（上下文膨胀 × TTFT 双轴叠加图）
  - 一键导出带 BOM 的 UTF-8 CSV（Excel 直接打开不乱码）

## CLI 参数与 HTTP API

### CLI 参数（`server.mjs`）
| 参数 | 默认值 | 说明 |
|---|---|---|
| `--cli` | `false` | 仅在终端输出汇总与每日柱状图，不常驻 Web 服务 |
| `--range <r>` | `7d` | 时间范围：`today` \| `24h` \| `48h` \| `3d` \| `7d` \| `14d` \| `30d` \| `all` |
| `--port <n>` | `3439` | Web 服务监听端口 |
| `--host <addr>` | `127.0.0.1` | 绑定地址（默认仅本机可访问） |
| `--dir <path>` | `~/.gemini/antigravity` | Antigravity 数据根目录（需含 `conversations/`） |
| `--cache-dir <path>` | `./cache` | 增量索引缓存目录 |
| `--bot <name>` | `all` | 多实例数据集中按 `bot` 字段筛选 |
| `--no-local-sync` | `false` | 跳过本地目录扫描，仅读取现有缓存 |
| `--title <text>` | `""` | 自定义看板标题（注入 `window.__AGY_META__`） |
| `--source-label <text>` | `""` | 自定义副标题数据源描述 |
| `--default-range <r>` | `""` | 覆盖前端默认时间范围 |

### HTTP API
- `GET /api/health` — 健康检查 `{ ok, pid, port, title }`
- `GET /api/overview?range=7d&bucket=day&model=all&role=all&refresh=0` — 全量概览数据
- `GET /api/quota?group=gemini&resetsIn=3d%205h&left=24&top=5` — 按模型池与重置周期测算消耗及满池线性估算（与 `node quota.mjs --json` 同源）
- `GET /api/session?id=<rootId>`（或 `/api/session/<rootId>`）— 单个根会话及子代理逐轮明细
- `POST /api/refresh` — 触发增量重扫
- `GET /api/export.csv?range=all&model=all&role=all` — 导出当前筛选条件的 CSV

## 文件结构

```text
agy-usage/
├── server.mjs           # HTTP 服务 + CLI 报表入口
├── scanner.mjs          # 零依赖 Protobuf 解析器、分段计费与增量 SQLite 索引
├── quota.mjs            # 配额周期消耗速查模块 & Agent CLI 脚本（与 /api/quota 同源）
├── ui.html              # 零依赖原生 Canvas 交互式看板（含配额周期速查面板与深/浅双主题）
├── pricing.json         # 可热编辑的模型单价表（支持 effectiveSchedule）
├── launch-desktop.mjs   # Windows 无窗口桌面应用启动器（Edge/Chrome --app）
├── launch-desktop.vbs   # Windows 双击静默启动封装
├── start-agy-usage.cmd  # Windows 一键启动并打开浏览器
├── agy-usage.ico        # 桌面快捷方式图标
├── package.json         # 元信息与 npm scripts（零 dependencies）
├── LICENSE              # MIT
└── README.md            # 本文件（含 AI Agent 教学指南）
```

## 隐私与安全说明

- `scanner.mjs` 仅对 Antigravity 的 `.db` 文件使用 `{ readOnly: true }` 打开，不执行任何写入。
- 前端所有会话标题、工作区路径、模型名称均经过 `escHtml` 转义。
- `server.mjs` 默认仅监听 `127.0.0.1`，不向任何外部地址发送请求。
- 本地索引目录 `cache/` 与所有 `*.sqlite*` 已写入 `.gitignore`，不会被误提交。

## License

MIT
