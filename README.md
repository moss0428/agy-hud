# Agy HUD

用于 **Antigravity CLI (`agy`)** 的精致终端状态栏插件，零外部依赖（仅需 Node.js >= 18）。采用 TrueColor 柔和暗色系配色、亚格平滑进度条（`▏▎▍▌▋▊▉`）、几何状态图标，以及右侧全透明背景彩色像素画 **`Google`** 标志。

## 功能特性

1. **第 1 行｜多额度池 5h / 周额度与重置倒计时（支持多窗口自动同步）**：
   - 自动分组渲染 `quota` 中的全部额度池（如 `✦ Gemini`、`◈ Claude/GPT`、`◆ Argon` 及其他自定义池子），5h 与周额度各自显示嵌入式数值进度条与重置倒计时（如 `↻3h45m`、`↻5d8h`、`↻<1m`）。
   - 显示剩余额度百分比，余量 `< 30%` 琥珀黄、`< 10%` 绯红。
   - 内置**多窗口额度自动同步**（按登录邮箱隔离，同一重置周期内自动取各窗口最新消耗后的余量，跨周期自动失效），多个 `agy` 窗口无需手动 `/usage` 也能保持额度一致。
2. **第 2 行｜当前会话上下文占比 + 活跃子代理数 + 进行中后台任务数 + 模型与思考强度 + 近 8h / 7d 总 Token 用量 + 彩色像素 `Google`**：
   - 左侧使用动态象限仪表图标（`○ ◔ ◑ ◕ ●`）+ 亚格平滑进度条展示上下文占用与精简 token 用量（如 `188k/512k`，可通过 `AGY_HUD_SHOW_TOKENS=0` 隐藏）。
   - 进度条以**自动压缩上限**而非模型原生窗口（如 `1M`）为 100% 基准，因为 `agy` 会在远低于原生窗口时自动压缩。上限按以下优先级确定：`AGY_HUD_COMPACT_LIMIT=off`（回退原生窗口）→ payload 中的 `context_window.max_context_tokens` 等字段 → `AGY_HUD_COMPACT_LIMIT` → `AGY_CLI_AUTO_COMPACT_OVERRIDE` → 原生窗口大于 `512k` 的模型默认按 `512k`。
   - 上下文颜色阈值（相对压缩上限）：`< 70%` 翡翠绿、`>= 70%` 琥珀黄、`>= 90%` 绯红。
   - 中间同屏显示活跃子代理数（`◇` / `❖ 子代理`）与进行中后台任务数（`▹` / `▸ 后台任务`）；为 `0` 时保持低饱和度灰蓝，大于 `0` 时切换为高亮胶囊徽章。
   - 后台任务后展示当前会话使用的**模型名称与思考强度**（如 `✦ Gemini 4 Neon · High`、`◈ Claude Opus 4.6 · Max`），自动识别模型系列与强度分级着色（可通过 `AGY_HUD_SHOW_MODEL=0` 隐藏）。
   - 模型名后展示**近 8 小时与近 7 天滚动总 Token 用量**（如 `Σ 8h 107M · 7d 1.44B`）：默认同时合并统计 Antigravity CLI（`~/.gemini/antigravity-cli/brain`）与桌面/IDE 端（`~/.gemini/antigravity/brain`）的本地调用日志，默认按全量总 Token（`input_tokens + cache_read_tokens + output_tokens`）汇总，并采用按文件 `(mtimeMs, size)` 增量缓存与分钟级时间分桶（当前会话实时刷新、全目录扫描 5 秒节流，可通过 `AGY_HUD_SHOW_USAGE=0` 隐藏）。
   - 右侧占满整体 **3 行高度**展示**全透明背景 `27×6` TrueColor 彩色像素 `Google`**：严格采用 Google 品牌四原色与终端默认透明背景（`\x1b[49m`），不留黑底；窄终端或无间隙模式下自动回退为精简单行彩色 `Google`（可通过 `AGY_HUD_BRAND=mini` 强制单行或 `off` 关闭）。

## 安装与启用

### 1. 安装插件

```bash
git clone https://github.com/moss0428/agy-hud.git
cd agy-hud
agy plugin install .
```

### 2. 预览效果

```bash
node ~/.gemini/config/plugins/agy-hud/scripts/statusline.mjs --demo
```

### 3. 启用状态栏

在终端执行以下命令写入 `~/.gemini/antigravity-cli/settings.json`：

```bash
# 默认叠加在内置状态栏下方（推荐）
node ~/.gemini/config/plugins/agy-hud/scripts/install.mjs

# 或者完全替换内置状态栏
node ~/.gemini/config/plugins/agy-hud/scripts/install.mjs --replace
```

也可直接在 `agy` 会话中输入 `/statusline node ~/.gemini/config/plugins/agy-hud/scripts/statusline.mjs` 启用，或输入 `/statusline delete` 恢复默认。

## 环境变量配置

- `NO_COLOR=1`：关闭 ANSI 颜色，降级为纯文本 ASCII 进度条与纯文本 `Google`。
- `AGY_HUD_SHOW_TOKENS=0`：隐藏第 2 行进度条右侧的 token 用量摘要。
- `AGY_HUD_SHOW_MODEL=0`：隐藏第 2 行后台任务后的当前模型与强度显示。
- `AGY_HUD_SHOW_USAGE=0`：隐藏第 2 行模型名后的近 8 小时与近 7 天总 token 统计。
- `AGY_HUD_USAGE_MODE=all`：滚动总 token 口径，支持 `all`（默认，含 `cache_read_tokens`）或 `uncached`（仅 `input_tokens + output_tokens`）。
- `AGY_HUD_BRAIN_DIR`：自定义扫描的 `brain` 日志目录（多个目录用系统路径分隔符如 `:` 分隔；设置后仅扫描指定目录）。
- `AGY_HUD_USAGE_CACHE_PATH`：自定义滚动 token 用量增量缓存文件路径（默认位于系统临时目录 `agy-hud-token-usage.json`）。
- `AGY_HUD_USAGE_SCAN_TTL=5`：全目录扫描节流秒数（默认 `5` 秒；设为 `0` 每次都全量检查各目录变更，当前会话仍实时刷新）。
- `AGY_HUD_COMPACT_LIMIT=512k`：自定义上下文进度条 100% 对应的自动压缩上限，支持 token 数（`700000`）、`K`/`M` 写法（`800K`、`0.5M`）、百分比（`80%`）；设为 `off` 则按模型原生窗口计算。未设置时会自动读取 `AGY_CLI_AUTO_COMPACT_OVERRIDE`，仍未设置则对原生窗口大于 `512k` 的模型默认取 `512k`。
- `AGY_HUD_BAR_WIDTH_QUOTA=8`：自定义额度进度条宽度（默认 `8`）。
- `AGY_HUD_BAR_WIDTH_CONTEXT=16`：自定义上下文进度条宽度（默认 `16`）。
- `AGY_HUD_BRAND=pixel`：控制右侧品牌标志，支持 `pixel`（占满 3 行的彩色像素 `Google`，默认）、`mini`（精简单行彩色 `Google`）或 `off`（关闭）。
- `AGY_HUD_QUOTA_SYNC=0`：关闭多窗口额度自动同步缓存。
- `AGY_HUD_LINE_GAP=1`：控制两行进度条之间的垂直空行间距（`0`–`3`，默认 `1` 行）。

## 校验与测试

```bash
npm test
agy plugin validate --strict .
```
