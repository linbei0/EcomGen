# @ecomgen/web

EcomGen 桌面优先工作台前端，基于 React 19、Vite 6、Ant Design 6、React Router 7、TanStack Query 5 与 Motion 构建。

前端只通过 REST 与 SSE 同 `apps/api` 通信，不直连 Redis、SQLite、本地文件系统或外部模型 Provider；REST 响应是状态真相，SSE 仅触发 TanStack Query 缓存失效。

## 本地开发

在仓库根目录安装依赖后启动后端与前端：

```bash
pnpm install
pnpm dev:api        # 默认监听 http://127.0.0.1:8787
pnpm dev:web        # Vite 开发服务器，默认将 /api 代理至 127.0.0.1:8787
```

如需运行完整生成链路，另启 Redis 与 `pnpm dev:worker`。

常用包内脚本：

```bash
pnpm --filter @ecomgen/web build    # tsc 类型检查 + vite build
pnpm --filter @ecomgen/web test     # Vitest（jsdom + MSW）
pnpm --filter @ecomgen/web gen:api  # 从根目录 openapi.yaml 重新生成 src/api/schema.d.ts
```

### 环境变量

可按需在 `apps/web/.env` 中配置（参考 `.env.example`）：

- `VITE_API_BASE_URL`：**构建期**环境变量。不设置时默认走同源相对路径 `/api/v1`（本地开发由 Vite 代理转发，Docker Compose 部署由 API 同源托管）。前后端分离部署时，必须在 `build` 前设置为浏览器可达的 API 基地址（如 `https://api.example.com/api/v1`），并在后端配置 `ECOMGEN_CORS_ORIGINS`。

## 目录结构

```text
src/
  app/         应用根组件与路由表（routes.tsx，路由级代码分割）
  api/         openapi-fetch 客户端、错误规范化、Query Key 工厂、SSE 失效映射与运行时适配层
  design/      设计 tokens、Ant Design 主题与动效预设
  features/    按业务域拆分的功能模块：
                 home / projects / providers / workbench / library /
                 models / patterns / pattern-drafts / suite-forge
  lib/         纯函数工具（阶段推导、分组、成本文案等）
  styles/      全局样式
  test/        Vitest 配置与手写 MSW handlers
```

### 页面路由

| 路由 | 页面 |
| --- | --- |
| `/` | 项目画廊（首页） |
| `/projects/:projectId` | 项目工作台（配置 → 分镜 → 结果、编辑、分层与导出） |
| `/library` | 全局资产库 |
| `/models` | 模特库 |
| `/patterns` | 花型工坊（正式花型库） |
| `/patterns/:patternId` | 花型工作区（预览、版本栈、成包流水线） |
| `/pattern-drafts` | 花型草稿列表 |
| `/pattern-drafts/:draftId` | AI 起稿工作台（参考图、多候选对比、整图/选区改稿与定稿） |
| `/suite-forge` | 套图工坊 |

## 接口契约同步

接口契约的唯一手写真相源是 `packages/contracts/src` 中的 TypeBox Schema。变更跨应用接口时的标准流程：

1. 修改 `packages/contracts/src` 对应 Schema；
2. 在根目录运行 `pnpm gen:openapi` 更新 `openapi.yaml`；
3. 运行 `pnpm --filter @ecomgen/web gen:api` 重新生成 `src/api/schema.d.ts`；
4. 同步更新 `src/test/msw/handlers.ts` 中的 Mock 响应。

## 字体

展示字体（得意黑 Smiley Sans）与等宽字体（JetBrains Mono）自托管于 [`public/fonts/`](./public/fonts/README.md)，缺失时自动回退至系统字体。
