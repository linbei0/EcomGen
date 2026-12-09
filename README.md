# EcomGen

简体中文 | [English](./README.en.md)

EcomGen 是一款面向个人卖家的本地优先电商 AI 视觉工作台。它把商品事实、真值素材、目标市场和平台规范整理成可审核、可编辑的分镜，通过后台 Worker 调用生图与分割模型，完成从分镜规划、批量生图、局部编辑、AI 分层到 ZIP/PSD 导出的完整流程；同时内置套图工坊、模特库与 POD 花型工坊。

## 工作台预览

| 项目入口 | 商品配置 |
| --- | --- |
| ![EcomGen 项目入口](./docs/assets/ecomgen-home-overview.png) | ![EcomGen 商品配置](./docs/assets/ecomgen-project-setup.png) |

| 分镜确认 | 生成结果 |
| --- | --- |
| ![EcomGen 分镜确认](./docs/assets/ecomgen-storyboard-selection.png) | ![EcomGen 生成结果](./docs/assets/ecomgen-generation-results.png) |

## 核心能力

### 电商套图工作台

- **项目化事实约束**：统一管理商品描述、已核实事实（`verifiedFacts`）、禁止声明、品牌规范、目标市场、平台、文案语种与默认生成模式。
- **三种规划模式**：支持 `AI 智能规划`、`手动选择` 和 `套图` 三种入口，并提供“最近配置”快照一键复用历史参数。
- **Pi Agent 分镜规划**：基于内置模板、套图与平台规则直接产出可执行生图 Prompt，支持按需开启受控联网视觉研究（仅作视觉灵感，不写入商品事实）。
- **内置模板与套图库**：内置 25 种电商图片模板（支持导入自定义模板）与 1,173 套可复用分镜套图，覆盖 24 个一级类目与 169 个二级类目；通过 8 种分镜角色（主图 / 痛点 / 对比 / 场景 / 细节 / 信任 / 变体 / 转化）避免套图同质化。
- **像素保护与可追溯**：区分 `PRODUCT_TRUTH`、包装图与参考图；`PIXEL_PROTECTED` 模式强制使用当前项目的商品真值素材。每次生成均落盘 `compiledPrompt` 与实际下发参数快照。
- **编辑、AI 分层与导出**：支持输出分支上的蒙版重绘、画布外扩与多版本编辑会话；支持 AI 元素识别与逐层 PNG / ZIP / PSD 导出；审核完成后一键打包 ZIP 并附带 `manifest.json`。

### 套图工坊、模特库与资产库

- **套图工坊（Suite Forge）**：上传一组爆款商品图，由 Agent 反推出 Campaign Style Lock、分镜顺序与逐镜 Prompt 模板，沉淀为可复用的套图资产。
- **模特库**：维护模特身份档案（性别、年龄、族裔、身高、体型），通过选角任务生成外观一致的多姿态定妆照与场景图。
- **全局资产库**：跨项目集中浏览上传素材、生成结果与分层文件，一键复用到其他项目。

### 花型工坊（POD）

- **AI 起稿工作台**：以可恢复的草稿空间承载多参考图（含手绘草图）起稿、多候选对比、整图/选区改稿与去底处理，确认定稿后再入正式花型库。
- **花型资产与衍生**：支持从商品图提取、AI 起稿或直接上传，提供确定性 HSL 改色与生成式构图/画风衍生（保留血缘）。
- **本地验缝与成包流水线**：本地像素比对给出“可平铺 / 接缝明显”判定，不改动画稿；回答品类规格、版式与目标平台后，一键串起「验缝 → 300DPI 规格包与示意图 → 跨境 Listing 文案」。满印版式遇到验缝未通过（非镜像排列）时显式停靠交由用户裁决，不静默降级。

### Provider 与安全边界

- **多协议模型适配**：支持 OpenAI-compatible 推理与生图、Google Gemini 原生生图（Nano Banana，NB3 起含原生透明底与 8K），以及 fal.ai SAM 3、自部署 Grounded-SAM、Seedream 图层拆分、Gemini 图层分解（Nano Banana 3）、Gitee AI SAM 3 等分割协议；联网研究支持 Brave、Tavily 与自部署 SearXNG。
- **本地密钥隔离**：API Key 由后端加密存储，前端不直连 Redis、SQLite、本地目录或外部 Provider，凭据不进入 Prompt、日志或导出清单。

## 工作原理

```mermaid
flowchart LR
  A[商品事实与素材] --> B[API 校验并入队]
  B --> C[Pi Agent 读取规范并生成最终 Prompt]
  C --> D[用户审阅与编辑分镜]
  D --> E[Worker 校验条件并调用 Provider]
  E --> F[编辑 / AI 分层 / 审核]
  F --> G[ZIP / PSD 与 manifest 导出]
```

API 只负责校验、持久化和入队；Pi Agent 负责理解电商规范并写出最终 Prompt；Worker 只做取消、资产、能力与参数检查后执行调用。REST 是状态真相，SSE 只用于通知前端刷新查询。完整设计见 [`ARCHITECTURE.md`](./ARCHITECTURE.md)。

## 快速开始

### 方式一：Docker Compose（推荐直接使用）

Docker Compose 会启动 Redis、API 和 Worker，并由 API 直接托管前端静态资源，**只需暴露一个端口（`8787`）**。

1. 复制环境变量模板并生成 32 字节 Base64 主密钥：

```bash
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

2. 将输出填入 `.env` 中的 `ECOMGEN_MASTER_KEY`（不要提交 `.env`），然后启动：

```bash
docker compose up -d --build
```

启动后访问 `http://127.0.0.1:8787` 即可使用（部署至服务器时建议前置 Nginx / Caddy 反代并启用 HTTPS）。查看日志或停止：

```bash
docker compose logs -f api worker
docker compose down
```

### 方式二：本地开发

**环境要求**：Node.js 22+、pnpm 11（仓库锁定 `11.19.0`）、Redis 6.2+（或本地 Redis 7 容器），以及至少一个可用的推理与生图 Provider。

1. 安装依赖并准备 `.env`：

```bash
corepack enable
pnpm install
cp .env.example .env
```

按上文方法生成 `ECOMGEN_MASTER_KEY` 写入 `.env`。默认数据目录为 `./data`，Redis 地址为 `redis://127.0.0.1:6379`。

2. 启动服务（先确保 Redis 已运行）：

```bash
pnpm dev
```

或在三个终端分别启动：

```bash
pnpm dev:api       # http://127.0.0.1:8787
pnpm dev:worker    # 就绪后输出 "ecomgen worker ready"
pnpm dev:web       # Vite 开发服务器，通常为 http://127.0.0.1:5173
```

> **前后端分离部署提示**：若单独托管前端，`VITE_API_BASE_URL` 是**构建期**变量，需在 `pnpm --filter @ecomgen/web build` 前设为浏览器可达的 API 地址（如 `https://api.example.com/api/v1`），同时在后端设置 `ECOMGEN_CORS_ORIGINS` 白名单。同源托管（Docker Compose 或本地 Vite 代理）无需设置。

### Provider 配置要点

进入工作台右上角设置抽屉即可配置模型与搜索源：

- **OpenAI-compatible Images**：填写兼容 `/images/generations` 与 `/images/edits` 的 Base URL 与模型 ID。
- **Google Gemini 原生生图（Nano Banana）**：Base URL 填 `https://generativelanguage.googleapis.com/v1beta`（或透传该协议的中转地址），生图 API 类型选 `gemini`。模型 ID 如 `gemini-nano-banana-3`（支持 1K/2K/4K/8K 与原生透明底）、`gemini-nano-banana-2.1`、`gemini-3-pro-image`、`gemini-2.5-flash-image`。参考图以内联方式发送；NB3 起支持参数级透明底（`background: transparent` 自动输出 RGBA PNG），更早模型无 alpha。由于协议不支持 OpenAI 式蒙版，局部蒙版重绘与画布外扩会按能力检查显式拒绝。
- **Gemini 图层分解（Nano Banana 3）**：分割协议选 `gemini_layerize`，一次请求把整图拆成补绘背景 + 多张透明前景层（元素像素仍取自原图，模型只决定选区）。需上游透传多图输出：官方 API 可用；**部分中转只返回单图，不支持图层分解**（其透明底、8K 与生图编辑可能正常），接入前请先确认上游是否透传多 part 图像。
- **图像分割与联网搜索**：按需配置分割 Provider（用于 AI 分层）与搜索源（按数值优先级串行回退）。

## 界面导航

| 路由 | 页面 | 用途 |
| --- | --- | --- |
| `/` | 项目画廊 | 新建、归档、恢复与删除项目，进入各功能工作台与设置 |
| `/projects/:projectId` | 项目工作台 | 配置 → 分镜 → 结果三阶段，完成素材、规划、生图、编辑、分层与导出 |
| `/library` | 全局资产库 | 跨项目浏览与复用素材、生成结果和分层文件 |
| `/models` | 模特库 | 创建模特身份，用选角任务生成一致的定妆照与场景图 |
| `/patterns` | 花型工坊 | 管理正式花型资产、提取/衍生、验缝、规格包与 Listing 文案 |
| `/patterns/:patternId` | 花型工作区 | 预览原图/平铺/规格包、运行成包流水线、查看版本血缘 |
| `/pattern-drafts` | 花型草稿列表 | 管理尚未定稿的花型创作草稿 |
| `/pattern-drafts/:draftId` | AI 起稿工作台 | 多参考图起稿、候选对比、整图/选区改稿、去底与定稿入库 |
| `/suite-forge` | 套图工坊 | 上传爆款参考套图，反推为可复用套图模板 |

## 技术栈与项目结构

| 层 | 主要技术 |
| --- | --- |
| Web | React 19、Vite 6、Ant Design 6、React Router 7、TanStack Query 5、Motion、openapi-fetch、ag-psd、fflate |
| API | Fastify 5、TypeBox、SQLite（better-sqlite3）、SSE、multipart、Sharp |
| Worker | BullMQ、Redis、Sharp、Archiver、ag-psd |
| Agent | `@earendil-works/pi-agent-core`、`@earendil-works/pi-ai` |
| 工程 | TypeScript ESM、pnpm workspace、Vitest、OpenAPI 3.1 |

```text
apps/
  api/              Fastify API、文件上传、Provider 配置与 SSE
  web/              React + Vite 桌面优先工作台
  worker/           BullMQ 消费者、规划/生图/编辑/分层/花型/导出执行器
packages/
  agent/            Pi Agent 运行时、只读业务工具与 Prompt 改写
  contracts/        跨应用领域类型与 TypeBox 契约真相源
  core/             SQLite 持久化、本地存储、密钥加密、指纹与流水线状态机
  ecom-skill/       内置 25 种电商图片模板与执行画像
  ecom-suite/       内置 1,173 套套图与 24/169 类目分类
  ecom-suite-forge/ 套图工坊系统提示与反推工作流规范
  jobs/             Redis、BullMQ 队列与项目事件总线
  providers/        OpenAI-compatible / Gemini / 分割 Provider 适配与探测
openapi.yaml        API 契约（由 packages/contracts 生成）
```

## 常用命令

```bash
pnpm test:affected     # 改动包及其依赖方测试（日常默认入口）
pnpm build:affected    # 改动包及其上游依赖构建
pnpm test:e2e:mock     # 运行 Mock API/Worker 全链路验收
pnpm gen:openapi       # 从 packages/contracts 重新生成 OpenAPI 契约
pnpm verify-contracts  # 校验 OpenAPI 与生成物一致性
pnpm build             # 全量构建全部 workspace 包
pnpm test              # 运行全部 Vitest 测试
```

延伸文档：
- 运行时架构与不变量：[`ARCHITECTURE.md`](./ARCHITECTURE.md)
- Pi Agent 适配层：[`packages/agent/README.md`](./packages/agent/README.md)
- Worker 任务执行器：[`apps/worker/README.md`](./apps/worker/README.md)
- Web 工作台前端：[`apps/web/README.md`](./apps/web/README.md)

## 致谢与上游来源

- 感谢 [Pi](https://github.com/badlogic/pi-mono) 提供 Agent 运行时基础能力。
- 感谢 [liangdabiao/ecom-details-image](https://github.com/liangdabiao/ecom-details-image) 提供电商图片模板与视觉规范参考；上游模板已固定版本内置于 `packages/ecom-skill`，来源与改造边界见 [`packages/ecom-skill/UPSTREAM.md`](./packages/ecom-skill/UPSTREAM.md)，套图工坊来源见 [`packages/ecom-suite-forge/UPSTREAM.md`](./packages/ecom-suite-forge/UPSTREAM.md)。
- 感谢 [LINUX DO](https://linux.do) 社区各位朋友在开发过程中的支持与反馈。
