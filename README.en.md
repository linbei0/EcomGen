# EcomGen

[简体中文](./README.md) | English

EcomGen is a local-first AI visual workbench for individual e-commerce sellers. It organizes product facts, product-truth assets, target markets, and platform constraints into an editable storyboard, then runs background workers to generate, edit, layer, and export complete image suites (ZIP / PSD). It also includes Suite Forge, a Model Library, and a POD Pattern Studio.

## Workbench preview

| Project gallery | Product setup |
| --- | --- |
| ![EcomGen project gallery](./docs/assets/ecomgen-home-overview.png) | ![EcomGen product setup](./docs/assets/ecomgen-project-setup.png) |

| Storyboard review | Generation results |
| --- | --- |
| ![EcomGen storyboard review](./docs/assets/ecomgen-storyboard-selection.png) | ![EcomGen generation results](./docs/assets/ecomgen-generation-results.png) |

## Features

### E-commerce suite workbench

- **Fact-grounded projects**: store product descriptions, `verifiedFacts`, prohibited claims, brand guidelines, target markets, platforms, copy languages, and default generation modes.
- **Three planning modes**: `AI planning`, `manual selection`, and `suite`, with recent-config snapshots for reusing prior planning setups.
- **Pi Agent storyboard planning**: reads built-in templates, suites, and platform guidance to write final, model-ready image prompts. Supports an optional web visual-research toggle (visual inspiration only; never promoted to product facts).
- **Templates & suite library**: ships 25 built-in e-commerce image templates (plus custom template import) and 1,173 reusable storyboard suites across 24 L1 and 169 L2 categories. Assigns 8 conversion-funnel shot roles (`HERO`, `PAIN_POINT`, `COMPARISON`, `SCENE`, `DETAIL`, `TRUST`, `VARIANT`, `CTA`) to prevent repetitive outputs.
- **Pixel protection & auditability**: distinguishes `PRODUCT_TRUTH`, packaging, and reference assets; `PIXEL_PROTECTED` mode enforces current-project product-truth inputs. Every output persists its exact `compiledPrompt` and dispatched parameter snapshot.
- **Editing, AI layering & export**: branch-based masked inpainting, outpainting, and versioned edit sessions; AI element segmentation exporting per-layer PNG, ZIP, and PSD files; manual review followed by ZIP export with `manifest.json`.

### Suite Forge, Model Library & Asset Library

- **Suite Forge**: upload a set of high-performing product images and let the Agent reverse-engineer a Campaign Style Lock, shot sequence, and per-shot prompt templates into a reusable suite.
- **Model Library**: define model identities (gender, age, heritage, stature, build) and run casting jobs for consistent multi-pose portraits and scene shots.
- **Global Asset Library**: browse uploads, generated outputs, and layer files across all projects and reuse them anywhere.

### Pattern Studio (POD)

- **AI drafting workbench**: persistent design drafts supporting multi-image references (including hand-drawn sketches), candidate comparison, full-image or region-bounded edits, background cutout, and explicit finalization into the formal pattern library.
- **Pattern assets & derivation**: extract patterns from product photos, draft from prompts, or upload directly; derive variants via deterministic HSL recoloring or generative restyling with full lineage.
- **Local tiling check & packaging pipeline**: deterministic pixel comparison reports tileable vs. visible seam without altering the artwork. Answer three questions (print spec, layout, target platform) to run `tiling check -> 300DPI print pack & mockups -> cross-border listing copy`. Full-bleed (`TILE`) runs with a failed tiling check pause for a user decision instead of silently downgrading (except `MIRROR` repeat layouts, which are constructively seamless).

### Providers & security boundary

- **Multi-protocol providers**: supports OpenAI-compatible reasoning and image APIs, Google Gemini native image generation (Nano Banana; NB3 adds native transparency and 8K), segmentation providers (fal.ai SAM 3, self-hosted Grounded-SAM, Seedream layerize, Gemini layer decomposition (Nano Banana 3), Gitee AI SAM 3), and web search sources (Brave, Tavily, self-hosted SearXNG).
- **Local credential isolation**: API keys are encrypted at rest by the backend. The browser never connects to Redis, SQLite, local storage, or external providers directly, and credentials never appear in prompts, logs, or export manifests.

## How it works

```mermaid
flowchart LR
  A[Product facts & assets] --> B[API validates & enqueues]
  B --> C[Pi Agent reads guidance & writes final prompts]
  C --> D[User reviews & edits storyboard]
  D --> E[Worker checks guards & calls provider]
  E --> F[Edit / AI layering / Review]
  F --> G[ZIP / PSD & manifest export]
```

The API validates, persists, and enqueues; Pi Agent interprets e-commerce rules and writes final prompts; the Worker checks cancellation, assets, capabilities, and parameters before dispatching requests. REST is the source of truth; SSE only invalidates frontend caches. See [`ARCHITECTURE.md`](./ARCHITECTURE.md) for runtime invariants.

## Getting started

### Option 1: Docker Compose (recommended)

Docker Compose starts Redis, the API, and the Worker. The API serves the built frontend (`apps/web/dist`), so **only port `8787` needs to be exposed**.

1. Copy the environment template and generate a 32-byte Base64 master key:

```bash
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

2. Set `ECOMGEN_MASTER_KEY` in `.env` (never commit `.env`), then start the stack:

```bash
docker compose up -d --build
```

Open `http://127.0.0.1:8787` (on a remote server, front it with Nginx/Caddy and HTTPS). Tail logs or stop:

```bash
docker compose logs -f api worker
docker compose down
```

### Option 2: Local development

**Prerequisites**: Node.js 22+, pnpm 11 (pinned to `11.19.0`), Redis 6.2+ (a local Redis 7 container works well), and at least one reasoning and image provider.

1. Install dependencies and configure `.env`:

```bash
corepack enable
pnpm install
cp .env.example .env
```

Generate `ECOMGEN_MASTER_KEY` as shown above and add it to `.env`. By default, data is stored in `./data` and Redis connects at `redis://127.0.0.1:6379`.

2. Start services (with Redis running):

```bash
pnpm dev
```

Or run each process in its own terminal:

```bash
pnpm dev:api       # http://127.0.0.1:8787
pnpm dev:worker    # prints "ecomgen worker ready" when ready
pnpm dev:web       # Vite dev server, usually http://127.0.0.1:5173
```

> **Separate frontend deployment**: `VITE_API_BASE_URL` is a **build-time** variable. Set it to a browser-reachable API URL (e.g. `https://api.example.com/api/v1`) before running `pnpm --filter @ecomgen/web build`, and configure `ECOMGEN_CORS_ORIGINS` on the API. Same-origin setups (Docker Compose or local Vite proxy) do not need either setting.

### Provider configuration notes

Open the settings drawer in the top-right corner of the workbench:

- **OpenAI-compatible Images**: provide a Base URL and model ID supporting `/images/generations` and `/images/edits`.
- **Google Gemini native image generation (Nano Banana)**: set Base URL to `https://generativelanguage.googleapis.com/v1beta` (or a relay that passes this protocol through), and image API type to `gemini`. Model IDs such as `gemini-nano-banana-3` (1K/2K/4K/8K and native transparency), `gemini-nano-banana-2.1`, `gemini-3-pro-image`, `gemini-2.5-flash-image`. References are sent inline; from NB3 onward parameter-level transparency is supported (`background: transparent` yields RGBA PNG), while earlier models have no alpha. Because Gemini does not support OpenAI-style masks, masked inpainting and outpainting are explicitly rejected by capability checks.
- **Gemini layer decomposition (Nano Banana 3)**: choose the `gemini_layerize` segmentation protocol to split a whole image into an inpainted background plus transparent foreground layers in one request (element pixels still come from the original image; the model only decides the selection). Requires the upstream to pass multi-image output through: the official API works, but **some relays return only a single image and do not support layer decomposition** (their transparency, 8K and image editing may still work); confirm your upstream passes multi-part images through before relying on it.
- **Segmentation & web search**: configure segmentation providers for AI layering and search sources (tried serially by numeric priority) for visual research.

## Navigation

| Route | Page | Purpose |
| --- | --- | --- |
| `/` | Project gallery | Create, archive, restore, and delete projects; open studios and settings |
| `/projects/:projectId` | Project workbench | Setup → Storyboard → Results: assets, planning, generation, editing, layering, export |
| `/library` | Global asset library | Browse and reuse uploads, outputs, and layer files across projects |
| `/models` | Model library | Create model identities and cast consistent portraits and scene shots |
| `/patterns` | Pattern Studio | Manage finalized POD patterns, extract/derive, verify tiling, print packs, listing copy |
| `/patterns/:patternId` | Pattern workspace | Preview artwork/tiling/print packs, run the packaging pipeline, inspect lineage |
| `/pattern-drafts` | Pattern drafts | Manage in-progress pattern drafting spaces |
| `/pattern-drafts/:draftId` | AI drafting workbench | Multi-reference drafting, candidate comparison, full/region edits, cutout, finalization |
| `/suite-forge` | Suite Forge | Reverse-engineer viral product suites into reusable templates |

## Tech stack & project structure

| Layer | Stack |
| --- | --- |
| Web | React 19, Vite 6, Ant Design 6, React Router 7, TanStack Query 5, Motion, openapi-fetch, ag-psd, fflate |
| API | Fastify 5, TypeBox, SQLite (better-sqlite3), SSE, multipart, Sharp |
| Worker | BullMQ, Redis, Sharp, Archiver, ag-psd |
| Agent | `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai` |
| Tooling | TypeScript ESM, pnpm workspace, Vitest, OpenAPI 3.1 |

```text
apps/
  api/              Fastify API, uploads, provider config, SSE
  web/              React + Vite desktop-first workbench
  worker/           BullMQ consumers for planning, generation, editing, layering, patterns, export
packages/
  agent/            Pi Agent runtime, read-only business tools, prompt revision
  contracts/        Cross-app domain types and TypeBox contract source of truth
  core/             SQLite persistence, local storage, encryption, fingerprinting, pipeline state
  ecom-skill/       25 built-in e-commerce image templates and execution profiles
  ecom-suite/       1,173 built-in suites and 24/169 category taxonomy
  ecom-suite-forge/ Suite Forge system prompt and reverse-engineering workflow
  jobs/             Redis, BullMQ queues, and project event bus
  providers/        OpenAI-compatible / Gemini / segmentation adapters and probes
openapi.yaml        API contract (generated from packages/contracts)
```

## Common commands

```bash
pnpm test:affected     # Run tests for changed packages and dependents (daily default)
pnpm build:affected    # Build changed packages and upstream dependencies
pnpm test:e2e:mock     # Run the full Mock API/Worker end-to-end suite
pnpm gen:openapi       # Regenerate OpenAPI spec from packages/contracts
pnpm verify-contracts  # Verify OpenAPI contract and generated artifacts
pnpm build             # Build all workspace packages
pnpm test              # Run all Vitest tests
```

Further reading:
- Runtime architecture & invariants: [`ARCHITECTURE.md`](./ARCHITECTURE.md)
- Pi Agent adapter: [`packages/agent/README.md`](./packages/agent/README.md)
- Worker executor: [`apps/worker/README.md`](./apps/worker/README.md)
- Web workbench frontend: [`apps/web/README.md`](./apps/web/README.md)

## Acknowledgements & upstream sources

- [Pi](https://github.com/badlogic/pi-mono) for the underlying Agent runtime.
- [liangdabiao/ecom-details-image](https://github.com/liangdabiao/ecom-details-image) for the e-commerce template and visual guidance baseline. Upstream templates are pinned inside `packages/ecom-skill`; see [`packages/ecom-skill/UPSTREAM.md`](./packages/ecom-skill/UPSTREAM.md) and [`packages/ecom-suite-forge/UPSTREAM.md`](./packages/ecom-suite-forge/UPSTREAM.md) for provenance and local boundaries.
- The [LINUX DO](https://linux.do) community for feedback and support throughout development.
