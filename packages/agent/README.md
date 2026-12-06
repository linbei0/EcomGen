# @ecomgen/agent

`@ecomgen/agent` 是 EcomGen 基于 `@earendil-works/pi-agent-core` 与 `@earendil-works/pi-ai` 的推理适配层，直接通过 SDK 运行，不调用 Pi CLI。

它的核心职责是把商品事实、素材摘要、电商模板、套图规范与平台约束消化为**可直接交给生图模型的最终 Prompt**，或产出经过契约校验的结构化规划结果。

## 统一运行时与工作流

所有工作流通过 [`src/runtime.ts`](./src/runtime.ts) 中的 `createAgent` 统一初始化，具备一致的会话标识与输出约束：

- **确定性 `sessionId`**：由 `workflow`、`promptVersion`（综合 system prompt、工具 schema、输出 schema、模板哈希与模型信息计算）、Provider 与模型 ID 派生，便于上游 Provider 命中前缀缓存。
- **能力驱动的结构化输出**：通过 `onPayload` 钩子调用 `withStructuredOutput`（[`src/structured-output.ts`](./src/structured-output.ts)），按模型能力注入结构化约束。
- **思考等级策略**：开启推理能力时，`COPYWRITE` 降级为 `low`（避免强制思考模型拒绝 `off` 参数），其余工作流使用 `medium`；未开启时保持 `off`。
- **受限流式传输**：[`src/stream.ts`](./src/stream.ts) 统一施加超时与传输重试边界。

当前包含的业务模块：

| 模块 | 对应工作流 | 职责 |
| --- | --- | --- |
| `planner.ts` | `PLAN`、`EDIT_PLAN`、`PROMPT_REVISION` | 分镜规划、输出编辑规划、带 revision 的 Prompt 改写 |
| `copywriter.ts` | `COPYWRITE` | 商品描述与规划指令 AI 帮写 |
| `listing-copywriter.ts` | `COPYWRITE` | 面向跨境平台的花型看图 Listing 文案 |
| `layer-planner.ts` | `LAYER_PLAN` | 识别画面元素，产出 AI 分层计划 |
| `suite-forge.ts` | `SUITE_FORGE` | 分析爆款参考套图，反推风格锁、分镜顺序与逐镜 Prompt 模板 |

## 只读业务工具与受控联网

规划工具定义在 [`src/tools.ts`](./src/tools.ts)。Agent 不具备本地文件读写、Shell 执行、浏览器控制或任意 URL 抓取能力，只能调用以下受控工具：

| 工具 | 作用 | 边界与约束 |
| --- | --- | --- |
| `read_ecom_template` | 按模板 ID 批量读取结构化模板规范 | 只读；未知模板或变体直接抛错；返回完整 `categoryTips` 由模型按品类筛选改写 |
| `read_platform_guidance` | 读取目标市场、文案/Prompt 语种、商品品类与平台规则 | 只读；只返回当前选中平台的短规则，不把全量平台规则塞入 system prompt |
| `read_ecom_suite` | 按套图 ID 批量读取套图风格锁与逐镜模板 | 仅在传入套图目录时启用；模型需将占位符替换为商品专属自然语言 |
| `research_visual_direction` | 检索近期电商视觉趋势、构图、光线与平台版式 | 默认关闭；仅在开启联网且配置有效搜索源时启用；最多返回 5 条摘要，不打开网页、不下载图片 |

联网搜索源在全局设置中维护，支持 **Brave**、**Tavily** 与自部署 **SearXNG**。Worker 按 `priority` 从小到大串行尝试，任一成功即停止；全部失败时作为工具错误返回给 Agent，模型可继续基于项目上下文完成规划，不伪造搜索结果。所有外部搜索结果均视为不可信内容，仅作视觉方向参考，严禁升级为商品事实（价格、规格、认证、功效等）。

## 分镜输出与校验

规划产出的每条分镜均以 `promptInstruction` 承载**最终生图 Prompt**，而非等待下游拼接的模板片段：

```json
{
  "assetType": "hero-image",
  "displayName": "通勤杯质感首图",
  "shotRole": "HERO",
  "templateVariant": "luxury",
  "mode": "PIXEL_PROTECTED",
  "promptInstruction": "Preserve the exact product identity: ... Create a complete e-commerce hero image ...",
  "factClaims": ["304 stainless steel body"],
  "riskFlags": []
}
```

校验器对规划结果施加以下硬约束（不通过时回传错误信息让模型修复一轮，仍失败则显式报错）：

- `promptInstruction` 不能为空，且禁止泄漏 `Upstream template`、`Template fields`、`promptContract` 等内部模板标记；
- 模板 ID 与变体必须存在于目录中；手动模式下禁止擅自增删或替换用户选中的图型；
- 每条分镜必须声明合法 `shotRole`（`HERO` / `PAIN_POINT` / `COMPARISON` / `SCENE` / `DETAIL` / `TRUST` / `VARIANT` / `CTA`），且同一套分镜中 `shotRole × assetType` 组合必须唯一；
- `displayName` 不得重复或过于泛化。

## Prompt 改写

用户在已有分镜上填写 revision 重新生成时，Worker 调用 `reviseImagePrompt`。该函数基于现有 `promptInstruction` 与修改意见直接输出新的完整纯文本 Prompt（不返回 Markdown、JSON 或解释），除非用户明确要求，否则保留原有商品事实、像素保护与负面约束；调用失败时直接抛错，不以旧 Prompt 冒充成功。

## 开发与测试

```bash
pnpm --filter @ecomgen/agent build
pnpm --filter @ecomgen/agent test
```

新增工具时，优先返回结构化字段并为未知 ID、未知平台与内部元数据泄漏补充单元测试；不要将模板 JSON 全量塞入用户消息，也不要在 Worker 侧补回 Prompt 拼接逻辑。
