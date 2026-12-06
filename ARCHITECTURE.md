# 运行时架构与不变量

本文档记录 EcomGen 当前代码库中的运行时边界、数据流与核心不变量。新增功能或调整契约前，先对照本文档和对应模块源码，再决定改动落点。

## 核心模型

EcomGen 采用前后端分离的本地优先架构：**API 只做校验、持久化与入队；Agent 负责理解业务规则并产出最终 Prompt；Worker 只做执行、状态机推进与文件处理**。

```mermaid
flowchart LR
  Web["Web 工作台<br/>(apps/web)"] -->|REST / SSE| API["Fastify API<br/>(apps/api)"]
  API --> DB[("SQLite + 本地存储<br/>(packages/core)")]
  API -->|入队| Queue[("Redis / BullMQ<br/>(packages/jobs)")]
  Queue --> Worker["Worker 执行器<br/>(apps/worker)"]
  Worker --> Agent["Pi Agent 适配层<br/>(packages/agent)"]
  Worker --> Providers["Provider 适配器<br/>(packages/providers)"]
  Worker --> DB
  Worker -->|失效通知| Queue
  Queue -->|Pub/Sub| API
```

- **REST 是状态真相**：SSE 仅用于通知前端缓存失效并重新拉取数据，前端不依赖事件流回放来重建状态。
- **前端隔离**：浏览器不直连 Redis、SQLite、本地文件系统或外部模型 Provider；Provider API Key 仅由 API 接收并经 `SecretBox` 加密落盘，任何接口、日志、Prompt 或导出 `manifest.json` 都不得回传或写入凭据。

## 模块职责

| 模块 | 职责 | 明确不负责 |
| --- | --- | --- |
| `apps/api` | HTTP 校验、SQLite 持久化、请求指纹去重、Provider 配置、入队、SSE 推送；生产镜像下兼托管静态前端 | 调用推理/生图/分割模型、执行耗时图像合成或 ZIP 打包 |
| `apps/web` | 桌面优先工作台、React Query 状态查询、SSE 失效订阅、本地图层预览与交互 | 直连数据库/队列/Provider、在组件内兜底协议差异 |
| `apps/worker` | BullMQ 消费、任务取消与崩溃恢复、资产与能力校验、调用 Agent 与 Provider、图像合成、流水线推进与导出 | 在生图前拼接模板字符串、Campaign Style Lock 或隐含规则 |
| `packages/agent` | 基于 Pi 的统一 Agent 运行时、只读业务工具、受控联网搜索、结构化输出校验与 Prompt 改写 | 读写本地文件、执行 Shell、抓取任意 URL、直接操作数据库 |
| `packages/contracts` | TypeBox 领域契约（唯一手写真相源）、图像模型参数能力画像 | 运行时 I/O |
| `packages/core` | SQLite 仓储、本地文件存储、AES 密钥加密、请求指纹规范化、套图目录索引、花型流水线状态机 | 了解具体模型 Prompt 规则 |
| `packages/ecom-skill` | 内置 25 种电商图片模板目录、执行画像与默认尺寸 | 模型调用 |
| `packages/ecom-suite` | 内置 1,173 套可复用分镜套图与 24/169 两级类目体系 | 模型调用 |
| `packages/ecom-suite-forge` | 套图工坊反推系统提示与工作流规范 | 队列调度与落盘 |
| `packages/jobs` | Redis 连接、BullMQ 队列定义与项目级 Pub/Sub 事件总线 | 业务逻辑 |
| `packages/providers` | OpenAI-compatible / Gemini / 分割 Provider 适配、推理协议 Profile 与连通性探测 | 修改业务 Prompt 语义 |

## Prompt 生命周期

在电商套图主链路中，Prompt 的生成与执行被严格拆成三个阶段，目的是把“业务规则理解”与“确定性执行”解耦。

```mermaid
flowchart LR
  A[项目事实与素材] --> B[Pi Agent 调用只读业务工具]
  B --> C[产出完整 promptInstruction]
  C --> D[用户审阅与编辑]
  D --> E[Worker 校验条件并前置素材角色说明]
  E --> F[发送给生图 Provider]
  F --> G[落盘 compiledPrompt 与生成快照]
```

### 1. 规划阶段（Agent）

`packages/agent/src/runtime.ts` 统一创建 Pi `Agent`，为每个工作流生成确定性 `sessionId`（绑定 workflow、prompt 版本哈希、Provider 与模型 ID），并按模型能力注入结构化输出约束。

规划时只向 Agent 暴露只读业务工具（定义于 `packages/agent/src/tools.ts`）：

- `read_ecom_template`：按模板 ID 批量读取内置及用户自定义模板的结构化构图、镜头、留白与 `categoryTips`。
- `read_platform_guidance`：读取当前项目的目标市场、文案语种、Prompt 语种、商品品类与目标平台约束。
- `read_ecom_suite`：在套图规划模式下按套图 ID 批量读取风格锁与逐镜模板。
- `research_visual_direction`：仅在项目开启联网开关且全局配置了有效搜索源（Brave / Tavily / SearXNG）时启用。按优先级串行调用，不访问任意网页、不下载图片，结果按不可信外部信息处理，仅用于视觉灵感，不得升级为商品事实。

工具返回的是结构化规范，而不是要原样发给生图模型的文本。Agent 必须将其消化并改写为自然、完整、可直接执行的 `promptInstruction`。

### 2. 分镜确认阶段（User）

- `StoryboardItem.promptInstruction` 即为最终生图 Prompt，用户在确认前可直接修改。
- `assetType` 为不可变的模板 ID 或套图分镜标识（`<suiteId>::<shotId>`），用于查找默认尺寸和参考图支持能力，不写入 Prompt。
- `shotRole` 标识单图在转化漏斗中的角色（`HERO` / `PAIN_POINT` / `COMPARISON` / `SCENE` / `DETAIL` / `TRUST` / `VARIANT` / `CTA`），规划后不可变，且同一套分镜内 `shotRole × assetType` 组合必须唯一。

### 3. 生图执行阶段（Worker）

`apps/worker/src/job-generation.ts` 按固定顺序执行：

1. 检查任务是否已取消，校验分镜归属、Provider 与模型能力（`openai_images` 或 `gemini`）。
2. 校验 `assetType` 能解析到有效模板或套图分镜；缺失时显式报错，不静默降级。
3. 当模式为 `PIXEL_PROTECTED` 时，强制要求存在当前项目的 `PRODUCT_TRUTH` 素材。
4. 按 `packages/contracts/src/image-model-params.ts` 中的模型画像解析尺寸、质量与输出格式；未知模型走最保守请求形状。
5. 普通生成直接使用 `item.promptInstruction.trim()`；若存在非 `retry` 的 `revision`，调用 `reviseImagePrompt` 生成新的完整 Prompt。若检测到旧版内部模板标记（如 `Upstream template`、`Template fields`、`promptContract`），直接失败并要求重新规划。
6. 若本次请求附带图片素材，Worker 按实际上传顺序前置固定角色说明（`withGenerationAssetRoles`），并使用确定性短指代（`P1`、`R1` 等）；真实素材 ID 不会进入模型上下文。
7. 将实际发送的完整文本写入 `compiledPrompt`，连同实际下发的生成参数快照一并落盘，确保可审计、可追溯。

## 关键运行时不变量

### 字段与契约不变量

| 字段 | 语义 | 约束 |
| --- | --- | --- |
| `assetType` | 模板 ID 或 `<suiteId>::<shotId>` | 规划后不可变；无法解析时必须失败 |
| `shotRole` | 转化漏斗角色 | 规划后不可变；`shotRole × assetType` 唯一 |
| `promptInstruction` | 用户可编辑的最终 Prompt | 须包含商品身份保持指令；禁止包含内部模板元数据 |
| `compiledPrompt` | 实际发给生图模型的完整文本 | 等于最终 Prompt 前置图片角色说明后的原文 |
| `referencedAssets` | 分镜关联素材 ID | 必须归属当前项目；商品真值图优先于参考图 |
| `factClaims` | 画面依赖的商品事实 | 只能源自项目 `verifiedFacts`，禁止凭空编造 |

### 幂等、计费安全与崩溃恢复

- **请求指纹去重**：API 创建任务时计算稳定请求指纹，重复请求复用处于 `QUEUED`、`RUNNING` 或 `SUCCEEDED` 状态的已有任务。
- **候选级幂等键**：每个生图候选对应唯一 `generationKey`，同时用作 Provider 的 `Idempotency-Key`、数据库唯一键和输出文件名后缀，避免重复消费产生多份落盘文件。
- **防未知计费重跑**：生图任务不开启 BullMQ 自动重试。发起外部 Provider 请求前，Worker 会写入 `EXTERNAL_REQUEST_STARTED` 标记；若进程在返回前崩溃，启动恢复会将该任务直接置为不可自动重试的 `FAILED`，避免重复扣费。终态写入与清空该标记在同一条 SQL 更新中原子完成。
- **中断任务恢复**：Worker 启动时调用 `recoverInterruptedJobs()`，将未进入外部不可逆窗口的残留 `RUNNING` 任务重新置为 `QUEUED` 并入队。

### 花型工坊（POD）流水线不变量

- **验缝只判不改**：本地验缝（`tile-verify.ts`）通过像素比对输出 `VERIFIED` / `FAILED`，绝不修改原图。
- **满印风险显式停靠**：成包流水线在 `TILE_CHECK` 完成后，若目标版式为满印（`TILE`）且验缝未通过，流水线会停在 `AWAITING_INPUT`（`SEAM_RISK`），交由用户裁决（改居中 / 换镜像排列 / 仍出满印），不会静默降级。唯一豁免的是镜像排列（`MIRROR`），因其接缝两侧像素构造性恒等。
- **规格包确定性合成**：300DPI 规格包与示意图由本地图像处理生成，永不经过生成式模型。

## 扩展指南

### 新增电商图片模板

1. 在 `packages/ecom-skill/src/templates/` 新增模板 JSON，运行 `pnpm --filter @ecomgen/ecom-skill gen:templates` 更新静态 manifest。
2. 在 `packages/ecom-skill/src/catalog.ts` 补充执行画像与默认尺寸。
3. 确认 `read_ecom_template` 能返回该模板的结构化规范，并补充解析测试。
4. 不要在 Worker 中为新模板增加 Prompt 拼接分支。

### 新增目标市场或平台

1. 在 `packages/contracts/src` 中补充合法枚举并重新生成 OpenAPI 与前端类型。
2. 在 `packages/agent/src/platform-guidance.ts` 中添加该平台的短结构化规则；不要把全量平台规则硬编码进 system prompt。
3. 确保手动规划模式不会因平台规则而擅自增删用户选中的图型。

### 新增或调整模型 Provider

- 推理协议差异统一收口在 `packages/providers/src/reasoning-profile.ts`（`ReasoningProtocolProfile`），不在业务代码或 Worker 中按 URL 或模型名分支判断。
- 图像模型参数能力差异统一声明在 `packages/contracts/src/image-model-params.ts`。
- 适配器不得暗中改写 `promptInstruction` 的业务语义；若需要新的协议字段（如正/负向 Prompt 分栏），必须在契约中显式建模。

## 契约与验证

`packages/contracts/src` 中的 TypeBox Schema 是 API 契约的唯一手写真相源；`openapi.yaml`、`openapi/schemas.generated.yaml` 与 `apps/web/src/api/schema.d.ts` 均为生成产物。

修改契约后执行：

```bash
pnpm gen:openapi
pnpm --filter @ecomgen/web gen:api
pnpm verify-contracts
```

日常开发按影响面验证：

```bash
pnpm test:affected     # 改动包及其依赖方测试
pnpm build:affected    # 改动包及其上游依赖构建
pnpm test:e2e:mock     # 任务编排、Provider 或导出改动时的全链路 Mock 验收
```
