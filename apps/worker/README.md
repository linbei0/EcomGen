# @ecomgen/worker

`@ecomgen/worker` 是 EcomGen 的 BullMQ 后台任务消费者。它的定位是**确定性执行器**：负责检查前置条件、调用 Agent 或外部 Provider、执行本地图像合成与打包、维护任务状态并发布 SSE 失效事件。

Worker 不负责理解业务模板或拼接业务 Prompt。

## 任务模块地图

入口位于 [`src/worker.ts`](./src/worker.ts)，按 `queueJob.data.kind` 分发到各专项执行模块：

| 模块 | 处理任务 | 说明 |
| --- | --- | --- |
| `job-plan.ts` | `plan` | 选取并压缩视觉素材，调用 Pi Agent 生成分镜规划 |
| `job-copywrite.ts` | `copywrite` | AI 帮写商品描述、规划指令或跨境 Listing 文案 |
| `job-generation.ts` | `generate` | 分镜生图、像素保护校验、参数分流与输出落盘 |
| `job-edit.ts` | `edit_plan`、`edit_generate` | 输出分支的编辑规划、蒙版重绘与画布外扩 |
| `job-layers.ts` | `layer_plan`、`layer_export` | AI 分层规划、调用分割 Provider 并合成 PNG/ZIP/PSD |
| `job-export.ts` | `export` | 将审核通过的产物打包为 ZIP 并生成 `manifest.json` |
| `job-suite-forge.ts` | `suite_forge` | 上传爆款套图，由 Agent 反推为可复用套图模板 |
| `job-model-cast.ts` | `model_cast` | 按模特身份生成多姿态定妆照与场景图 |
| `job-patterns.ts` | `pattern_extract`、`pattern_forge`、`pattern_derive`、`pattern_variant`、`pattern_tile_check` | 花型提取、起稿、确定性改色、生成式衍生与本地验缝 |
| `job-pattern-drafts.ts` | `pattern_draft_generate`、`pattern_draft_edit`、`pattern_draft_cutout`、`pattern_draft_process` | AI 起稿工作台的候选生成、整图/选区改稿、去底与后处理 |
| `job-print-pack.ts` | `print_pack` | POD 300DPI 规格包与示意图的本地确定性合成 |

支撑模块包括：`context.ts`（取消信号、状态更新与衍生图工具）、`visual-assets.ts`（素材筛选与角色句柄分配）、`vision-cache.ts`（视觉压缩图缓存）、`image-params.ts`（模型参数门控与格式兜底转码）、`tile-verify.ts` / `repeat-unit.ts` / `print-pack.ts`（花型本地图像算法）。

## 生图执行与 Prompt 不变量

`executeGeneration`（[`src/job-generation.ts`](./src/job-generation.ts)）严格执行以下约束：

```text
普通生成：compiledPrompt === withGenerationAssetRoles(promptInstruction.trim(), generationInputs, handles)
revision： compiledPrompt === withGenerationAssetRoles(reviseImagePrompt(promptInstruction, revision), generationInputs, handles)
```

执行流程：

1. **状态与归属检查**：校验任务未取消、分镜归属当前项目、Provider 与模型仍可用且具备 `openai_images` 或 `gemini` 能力。
2. **模板与像素保护检查**：校验 `assetType` 能解析到内置模板、用户模板或套图分镜；若为 `PIXEL_PROTECTED`，必须存在当前项目的 `PRODUCT_TRUTH` 素材。
3. **参数门控**：依据 `packages/contracts/src/image-model-params.ts` 的模型能力决定实际下发的尺寸、质量与输出格式；渠道未兑现目标格式时，本地用 Sharp 转码兜底以保证落盘格式一致。
4. **Prompt 校验与角色前置**：拒绝含内部模板标记（`Upstream template`、`Template fields`、`promptContract` 等）的旧 Prompt；若附带参考图，按实际上传顺序前置固定角色说明与短指代（`P1`、`R1`），不向模型暴露真实素材 ID。
5. **落盘与溯源**：将最终发送的 `compiledPrompt`、实际下发参数快照和文件哈希一并写入数据库，并发布 `output.created` 事件。

Worker 严禁：
- 往 Prompt 中拼接模板名称、模板字段、Campaign Style Lock、平台规则或固定负面词；
- 依据 `displayName` 改写或覆盖 `promptInstruction`；
- 静默清洗有问题的旧 Prompt 或掩盖缺失的 `PRODUCT_TRUTH` 输入。

## 幂等、恢复与流水线推进

- **候选级幂等**：每个候选生成稳定 `generationKey`，作为 Provider 的 `Idempotency-Key`、数据库唯一键与输出文件名后缀。重复消费时先查库，已有输出则直接复用。
- **外部请求计费保护**：调用外部生图接口前先写入 `EXTERNAL_REQUEST_STARTED`；若进程在返回前意外退出，启动恢复会将其标为不可自动重试的 `FAILED`，防止未知计费状态下重复请求。任务结束时，终态写入与清空标记在单条 SQL 更新中原子完成。
- **启动恢复与就绪信号**：启动时先清理过期编辑参考图，再通过 `recoverInterruptedJobs()` 恢复可安全重试的中断任务；待 BullMQ 连接就绪后打印 `ecomgen worker ready`（Mock E2E 与运维以此作为可接收任务的就绪信号）。
- **花型成包流水线**：`advancePatternPipeline` 在步骤任务进入 `SUCCEEDED` 后幂等推进下一步，且本身不抛错，避免把已成功任务改判失败。当满印版式遇到验缝未通过（且非构造性无缝的 `MIRROR` 排列）时，流水线显式停靠在 `AWAITING_INPUT` 等待用户裁决。

## 本地开发与验证

确保本机 Redis 已启动，且根目录 `.env` 中的 `REDIS_URL`、`ECOMGEN_MASTER_KEY`、`ECOMGEN_DATA_DIR`、`ECOMGEN_QUEUE_NAME` 与 API 保持一致：

```bash
pnpm dev:worker                    # 监听变更并启动 Worker
pnpm --filter @ecomgen/worker build
pnpm --filter @ecomgen/worker test
pnpm test:e2e:mock                 # 修改任务编排、Provider 或导出后必跑
```
