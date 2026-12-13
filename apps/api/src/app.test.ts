import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";

// App 级端点测试的边界在 Redis/BullMQ：状态真相是 SQLite 与 REST 响应，
// 入队只需要确认发生且方向正确，不应要求本地真实 Redis。
vi.mock("@ecomgen/jobs", async (importOriginal) => {
  // queueKindForJobType 等纯映射用真实现（mock 缺导出会让所有入队路由 500），只有连接与队列是替身。
  const actual = await importOriginal<typeof import("@ecomgen/jobs")>();
  const connection = { duplicate: () => connection, quit: async () => { } };
  return {
    ...actual,
    QUEUE_NAME: "ecomgen-test",
    createRedisConnection: () => connection,
    createJobQueue: () => ({ close: async () => { }, getJob: async () => undefined }),
    enqueue: vi.fn(async () => { }),
    RedisProjectEventBus: class {
      public async publish(projectId: string, type: string, data: unknown) {
        return { id: randomUUID(), projectId, type, occurredAt: new Date().toISOString(), data };
      }
      public async subscribe(_projectId: string, listener: (event: unknown) => void) {
        return async () => void listener;
      }
      public async close() { }
    }
  };
});

import type { FastifyInstance } from "fastify";
import { EcomRepository, LocalAssetStore, openDatabase } from "@ecomgen/core";
import { MODEL_SPEC_DEFAULTS, POD_MOCKUP_SCENE_VERSION, TILEABILITY_ALGORITHM_VERSION } from "@ecomgen/contracts";
import { buildApi, resolveCorsOrigins } from "./app.js";
import { enqueue } from "@ecomgen/jobs";

let dataDir = "";
let database: ReturnType<typeof openDatabase>;
let repository: EcomRepository;
let app: FastifyInstance;

/** 直接落一条花型供路由用；storagePath 传 null 模拟提取/起稿在途（尚无图稿）。三个花型 describe 共用。 */
function seedPattern(name: string, storagePath: string | null = "patterns/seed.png") {
  return repository.createPattern({
    name,
    sourceType: "UPLOADED",
    sourceJobId: null,
    sourceAssetHash: null,
    parentPatternId: null,
    storagePath,
    fileHash: storagePath ? `hash-${name}` : null,
    width: storagePath ? 800 : null,
    height: storagePath ? 800 : null,
    tags: [],
  });
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "ecomgen-api-test-"));
  app = await buildApi({ dataDir, redisUrl: "redis://127.0.0.1:6399", masterKey: Buffer.alloc(32, 7).toString("base64") });
  // 与 buildApi 共享同一个文件库，保证端点操作和断言看到相同的状态真相
  database = openDatabase(join(dataDir, "ecomgen.sqlite"));
  repository = new EcomRepository(database);
  // enqueue 是模块级共享 mock：逐用例重置到成功实现（once 行为会跨用例排队，只 clear 调用计数不够），
  // 断言不依赖文件内的执行顺序
  vi.mocked(enqueue).mockReset().mockResolvedValue(undefined);
});

afterEach(async () => {
  await app.close();
  database.close();
  rmSync(dataDir, { recursive: true, force: true });
});

type ProviderModels = Parameters<EcomRepository["saveProvider"]>[0]["models"];
type ProjectInput = Parameters<EcomRepository["createProject"]>[0];

const DEFAULT_MODELS: ProviderModels = [
  { id: "reasoner", supportsVision: true, supportsThinking: true, supportsTools: true, supportsStructuredOutput: true, imageApiKind: null },
  { id: "image", supportsVision: false, supportsThinking: false, supportsTools: false, supportsStructuredOutput: false, imageApiKind: "openai_images" }
];

function saveProvider(models: ProviderModels = DEFAULT_MODELS) {
  return repository.saveProvider({
    name: "test",
    baseUrl: "https://example.test/v1",
    encryptedApiKey: "encrypted",
    reasoningProtocol: "openai",
    models
  });
}

/** 项目字段默认值：用例只覆盖与自身规则相关的差异。 */
function makeProject(providerId: string, overrides: Partial<ProjectInput> = {}) {
  return repository.createProject({
    name: "cup",
    category: null,
    productDescription: null,
    verifiedFacts: [],
    prohibitedClaims: [],
    brandGuidelines: {},
    platformTargets: ["TAOBAO"],
    targetMarket: null,
    copyLanguage: null,
    reasoningProviderId: providerId,
    reasoningModelId: "reasoner",
    imageProviderId: providerId,
    imageModelId: "image",
    defaultMode: "CREATIVE",
    imageResolution: "1K",
    imageAspectRatio: "AUTO",
    candidatesPerType: 1,
    ...overrides,
  });
}

function seedFailedGenerateJob(): ReturnType<EcomRepository["createJob"]> {
  const provider = saveProvider();
  const project = makeProject(provider.id);
  const job = repository.createJob({ id: randomUUID(), projectId: project.id, storyboardItemId: null, type: "GENERATE", input: { candidateIndex: 1 }, providerId: provider.id, modelId: "image" });
  repository.updateJob(job.id, { status: "FAILED", progress: 100, error: { message: "fetch failed" } });
  return job;
}

describe("POST /api/v1/jobs/:jobId/retry", () => {
  it("重试成功后终止原失败任务并保留可追溯状态", async () => {
    const failed = seedFailedGenerateJob();
    const response = await app.inject({ method: "POST", url: `/api/v1/jobs/${failed.id}/retry` });
    expect(response.statusCode).toBe(202);
    const retried = response.json<{ id: string; type: string; status: string }>();
    expect(retried.id).not.toBe(failed.id);
    expect(retried.status).toBe("QUEUED");
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(repository.getJob(failed.id)).toMatchObject({ status: "CANCELLED", retryable: false });
    expect(repository.getJob(retried.id)?.status).toBe("QUEUED");
  });

  it("同一失败任务不可重复触发重试", async () => {
    const failed = seedFailedGenerateJob();
    const first = await app.inject({ method: "POST", url: `/api/v1/jobs/${failed.id}/retry` });
    expect(first.statusCode).toBe(202);
    const second = await app.inject({ method: "POST", url: `/api/v1/jobs/${failed.id}/retry` });
    expect(second.statusCode).toBe(409);
  });

  it("运行中与已成功的任务不可重试，避免叠加 Provider 调用", async () => {
    const provider = saveProvider();
    const project = makeProject(provider.id);
    const running = repository.createJob({ id: randomUUID(), projectId: project.id, storyboardItemId: null, type: "PLAN", input: {}, providerId: provider.id, modelId: "reasoner" });
    repository.updateJob(running.id, { status: "RUNNING" });
    const runningRetry = await app.inject({ method: "POST", url: `/api/v1/jobs/${running.id}/retry` });
    expect(runningRetry.statusCode).toBe(409);
    expect(enqueue).not.toHaveBeenCalled();

    const succeeded = repository.createJob({ id: randomUUID(), projectId: project.id, storyboardItemId: null, type: "PLAN", input: {}, providerId: provider.id, modelId: "reasoner" });
    repository.updateJob(succeeded.id, { status: "SUCCEEDED", progress: 100 });
    const succeededRetry = await app.inject({ method: "POST", url: `/api/v1/jobs/${succeeded.id}/retry` });
    expect(succeededRetry.statusCode).toBe(409);
  });
});

function seedProject(name: string) {
  const provider = saveProvider();
  return makeProject(provider.id, { name });
}

/** 与 buildApi 共享同一 dataDir：测试侧直接用 LocalAssetStore 落盘源文件，绕开 multipart 构造。 */
async function seedSourceAsset(repository: EcomRepository, projectId: string, content: Buffer, role: "PRODUCT_TRUTH" | "STYLE_REFERENCE" = "PRODUCT_TRUTH") {
  const stored = await new LocalAssetStore(dataDir).putAsset(projectId, "source.png", content);
  return repository.createAsset({ projectId, role, storagePath: stored.path, hash: stored.hash, originalName: "source.png", mimeType: "image/png", width: null, height: null });
}

describe("asset library", () => {
  it("从资产库复制图片到目标项目：新记录、独立文件，库列表按 hash 去重并映射来源", async () => {
    const sourceProject = seedProject("source");
    const targetProject = seedProject("target");
    const source = await seedSourceAsset(repository, sourceProject.id, await samplePng());

    const listing = await app.inject({ method: "GET", url: "/api/v1/library-assets" });
    expect(listing.statusCode).toBe(200);
    const listingBody = listing.json<{ items: Array<{ id: string; source: string; kind: string; url: string; thumbnailUrl: string }>; total: number }>();
    expect(listingBody.total).toBe(listingBody.items.length);
    const listed = listingBody.items.find((item) => item.id === `asset:${source.id}`);
    expect(listed).toMatchObject({ source: "UPLOADED", kind: "PRODUCT", url: `/api/v1/files/assets/${source.id}` });

    const response = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${targetProject.id}/assets/from-library`,
      payload: { itemId: `asset:${source.id}`, kind: "PRODUCT" },
    });
    expect(response.statusCode).toBe(201);
    const copied = response.json<{ projectId: string; role: string; hash: string; storagePath: string }>();
    expect(copied).toMatchObject({ projectId: targetProject.id, role: "PRODUCT_TRUTH", hash: source.hash });
    expect(copied.storagePath).not.toBe(source.storagePath);
    expect(await new LocalAssetStore(dataDir).exists(copied.storagePath)).toBe(true);
  });

  it("缩略图端点按内容 hash 惰性生成 webp，并作为库条目 thumbnailUrl", async () => {
    const project = seedProject("source");
    const source = await seedSourceAsset(repository, project.id, await samplePng());
    const listing = await app.inject({ method: "GET", url: "/api/v1/library-assets" });
    const listed = listing.json<{ items: Array<{ id: string; thumbnailUrl: string }> }>().items.find((item) => item.id === `asset:${source.id}`);
    const thumbnail = await app.inject({ method: "GET", url: listed!.thumbnailUrl });
    expect(thumbnail.statusCode).toBe(200);
    expect(thumbnail.headers["content-type"]).toContain("image/webp");
  });

  it("库列表包含生成结果并按 GENERATED 类型筛选", async () => {
    const project = seedProject("source");
    repository.saveStoryboard(project.id, "lock", "DRAFT", [{ assetType: "hero-image", displayName: "杯子首图", shotRole: null, templateVariant: null, candidateCount: 1, referencedAssets: [], mode: "CREATIVE", status: "DRAFT", promptInstruction: "hero", compiledPrompt: null, factClaims: [], riskFlags: [], sortOrder: 0 }]);
    const item = repository.listStoryboardItems(project.id)[0]!;
    const job = repository.createJob({ id: randomUUID(), projectId: project.id, storyboardItemId: item.id, type: "GENERATE", input: {} });
    const output = repository.createOutput({ projectId: project.id, storyboardItemId: item.id, jobId: job.id, candidateIndex: 1, generationSnapshot: null, storagePath: "outputs/gen.png", hash: "gen-hash", width: 1024, height: 1024 });

    const listing = await app.inject({ method: "GET", url: "/api/v1/library-assets?kind=GENERATED" });
    expect(listing.statusCode).toBe(200);
    const listed = listing.json<{ items: Array<{ id: string; source: string; kind: string; name: string; url: string }> }>().items.find((entry) => entry.id === `output:${output.id}`);
    expect(listed).toMatchObject({ source: "GENERATED", kind: "GENERATED", name: "杯子首图", url: `/api/v1/files/outputs/${output.id}` });

    // kind 允许列表必须跟随 LibraryItemKind 枚举，防止新增类型后路由误拒。
    const layerListing = await app.inject({ method: "GET", url: "/api/v1/library-assets?kind=LAYER" });
    expect(layerListing.statusCode).toBe(200);
  });

  it("库列表按来源项目与创建时间筛选，非法参数返回 400", async () => {
    const projectA = seedProject("Alpha");
    const projectB = seedProject("Beta");
    const productShot = await seedSourceAsset(repository, projectA.id, await samplePng(), "PRODUCT_TRUTH");
    await seedSourceAsset(repository, projectB.id, await samplePng({ r: 20, g: 180, b: 90 }), "STYLE_REFERENCE");

    const byProject = await app.inject({ method: "GET", url: `/api/v1/library-assets?projectId=${projectA.id}` });
    expect(byProject.statusCode).toBe(200);
    expect(byProject.json<{ items: Array<{ id: string }> }>().items.map((item) => item.id)).toEqual([`asset:${productShot.id}`]);

    // 时间条件接受只有日期的一侧（规范化为当天 UTC 零点）；项目与时间取交集，互不相容时结果为空。
    expect((await app.inject({ method: "GET", url: "/api/v1/library-assets?createdFrom=2000-01-01" })).json<{ total: number }>().total).toBe(2);
    const combined = await app.inject({ method: "GET", url: `/api/v1/library-assets?projectId=${projectB.id}&createdFrom=2000-01-01&createdTo=2000-12-31` });
    expect(combined.statusCode).toBe(200);
    expect(combined.json<{ total: number }>().total).toBe(0);

    // 非法 UUID、无法解析的时间与非法枚举都明确报 400，不静默忽略。
    expect((await app.inject({ method: "GET", url: "/api/v1/library-assets?projectId=../escape" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/v1/library-assets?createdTo=2026-13-45T00:00:00Z" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/v1/library-assets?modelHeritage=ATLANTIS" })).statusCode).toBe(400);
  });

  it("模特定妆照作为 MODEL 条目进库：无项目归属，按模特身份维度筛选", async () => {
    const project = seedProject("Alpha");
    const model = repository.createModel({ name: "小满", spec: MODEL_SPEC_DEFAULTS, notes: "" });
    const nordic = repository.createModel({ name: "阿岚", spec: { ...MODEL_SPEC_DEFAULTS, gender: "MALE", heritage: "NORTHERN_EUROPEAN" }, notes: "" });
    // 与 buildApi 共享同一 dataDir：测试侧直接落盘候选图，绕开生图流程。
    const portraitOf = async (target: typeof model, color: { r: number; g: number; b: number }) => {
      // model_portraits.job_id 有外键：定妆照落库前先建真实任务行。
      const job = repository.createJob({ id: randomUUID(), projectId: null, storyboardItemId: null, type: "MODEL_CAST", input: { modelId: target.id }, providerId: "provider-x", modelId: "image-x" });
      const stored = await new LocalAssetStore(dataDir).putModelPortrait(target.id, job.id, await samplePng(color));
      return repository.createModelPortrait({ modelId: target.id, jobId: job.id, storagePath: stored.path, hash: stored.hash, width: null, height: null, providerId: "provider-x", imageModelId: "image-x", aspectRatio: "1:1" });
    };
    const portrait = await portraitOf(model, { r: 200, g: 120, b: 40 });
    const nordicPortrait = await portraitOf(nordic, { r: 40, g: 120, b: 200 });

    const listing = await app.inject({ method: "GET", url: "/api/v1/library-assets?kind=MODEL" });
    const listed = listing.json<{ items: Array<{ id: string; source: string; projectId: string; projectName: string; url: string }> }>().items.find((item) => item.id === `model:${portrait.id}`);
    expect(listed).toMatchObject({ source: "MODEL", projectId: "", projectName: "模特库", url: `/api/v1/files/model-portraits/${portrait.id}` });
    // 定妆照的图片地址必须可下载；名字取模特名，因此资产库能用模特姓名搜到它。
    expect((await app.inject({ method: "GET", url: listed!.url })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/v1/library-assets?q=小满" })).json<{ total: number }>().total).toBe(1);
    expect((await app.inject({ method: "GET", url: `/api/v1/library-assets?projectId=${project.id}` })).json<{ total: number }>().total).toBe(0);

    // 身份维度在定妆照行上成立：单维命中、多维取交集；不加 kind=MODEL 也不会带出上传/生成行。
    const byHeritage = await app.inject({ method: "GET", url: "/api/v1/library-assets?kind=MODEL&modelHeritage=NORTHERN_EUROPEAN" });
    expect(byHeritage.json<{ items: Array<{ id: string }> }>().items.map((item) => item.id)).toEqual([`model:${nordicPortrait.id}`]);
    expect((await app.inject({ method: "GET", url: "/api/v1/library-assets?kind=MODEL&modelHeritage=EAST_ASIAN&modelGender=MALE" })).json<{ total: number }>().total).toBe(0);
    expect((await app.inject({ method: "GET", url: "/api/v1/library-assets?modelHeritage=EAST_ASIAN" })).json<{ items: Array<{ id: string }> }>().items.map((item) => item.id)).toEqual([`model:${portrait.id}`]);
  });

  it("库条目不存在或源文件缺失时返回 404 且不产生新记录", async () => {
    const sourceProject = seedProject("source");
    const targetProject = seedProject("target");
    const unknown = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${targetProject.id}/assets/from-library`,
      payload: { itemId: `asset:${randomUUID()}` },
    });
    expect(unknown.statusCode).toBe(404);

    const source = await seedSourceAsset(repository, sourceProject.id, await samplePng());
    await new LocalAssetStore(dataDir).delete(source.storagePath);
    const missingFile = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${targetProject.id}/assets/from-library`,
      payload: { itemId: `asset:${source.id}` },
    });
    expect(missingFile.statusCode).toBe(404);
    expect(repository.listAssets(targetProject.id)).toHaveLength(0);
  });

  it("from-library 复制同样执行容量上限与同内容校验", async () => {
    const source = await seedSourceAsset(repository, seedProject("source").id, await samplePng());

    const capacityTarget = seedProject("target-capacity");
    for (let index = 0; index < 6; index += 1) {
      repository.createAsset({ projectId: capacityTarget.id, role: "PRODUCT_TRUTH", storagePath: `assets/${capacityTarget.id}/${index}.png`, hash: `hash-${index}`, originalName: `${index}.png`, mimeType: "image/png", width: null, height: null });
    }
    const overCapacity = await app.inject({ method: "POST", url: `/api/v1/projects/${capacityTarget.id}/assets/from-library`, payload: { itemId: `asset:${source.id}`, kind: "PRODUCT" } });
    expect(overCapacity.statusCode).toBe(400);

    const duplicateTarget = seedProject("target-duplicate");
    const first = await app.inject({ method: "POST", url: `/api/v1/projects/${duplicateTarget.id}/assets/from-library`, payload: { itemId: `asset:${source.id}` } });
    expect(first.statusCode).toBe(201);
    const second = await app.inject({ method: "POST", url: `/api/v1/projects/${duplicateTarget.id}/assets/from-library`, payload: { itemId: `asset:${source.id}` } });
    expect(second.statusCode).toBe(400);
  });

  it("省略 kind 时沿用源资产 role", async () => {
    const sourceProject = seedProject("source");
    const targetProject = seedProject("target");
    const source = await seedSourceAsset(repository, sourceProject.id, await samplePng(), "STYLE_REFERENCE");
    const response = await app.inject({ method: "POST", url: `/api/v1/projects/${targetProject.id}/assets/from-library`, payload: { itemId: `asset:${source.id}` } });
    expect(response.statusCode).toBe(201);
    expect(response.json<{ role: string }>().role).toBe("STYLE_REFERENCE");
  });
});

/** 缩略图/尺寸路径需要能解码的真实图片；固定尺寸让断言稳定。 */
/** 默认纯色小图；换背景色即为不同内容 hash，用于构造需要区分的跨项目素材。 */
async function samplePng(background: { r: number; g: number; b: number } = { r: 200, g: 120, b: 40 }): Promise<Buffer> {
  return sharp({ create: { width: 16, height: 12, channels: 3, background } }).png().toBuffer();
}

function seedLayerProject(segmentationModelId: string | null) {
  const provider = saveProvider([
    { id: "reasoner", supportsVision: true, supportsThinking: true, supportsTools: true, supportsStructuredOutput: true, imageApiKind: null },
    { id: "reasoner-2", supportsVision: true, supportsThinking: true, supportsTools: true, supportsStructuredOutput: true, imageApiKind: null },
    { id: "sam-3", supportsVision: false, supportsThinking: false, supportsTools: false, supportsStructuredOutput: false, imageApiKind: null, segmentationProtocol: "fal" },
    { id: "layerize", supportsVision: false, supportsThinking: false, supportsTools: false, supportsStructuredOutput: false, imageApiKind: null, segmentationProtocol: "seedream_layerize" }
  ]);
  const project = makeProject(provider.id, {
    name: "layer-cup",
    imageModelId: null,
    segmentationModel: segmentationModelId ? { providerId: provider.id, modelId: segmentationModelId } : null,
  });
  repository.saveStoryboard(project.id, "", "CONFIRMED", [{ assetType: "hero", displayName: "主图", shotRole: null, templateVariant: null, candidateCount: 1, referencedAssets: [], mode: "CREATIVE", status: "CONFIRMED", promptInstruction: "", compiledPrompt: null, factClaims: [], riskFlags: [], sortOrder: 0 }]);
  const item = repository.listStoryboardItems(project.id)[0]!;
  const job = repository.createJob({ id: randomUUID(), projectId: project.id, storyboardItemId: null, type: "GENERATE", input: {} });
  const output = repository.createOutput({ projectId: project.id, storyboardItemId: item.id, jobId: job.id, candidateIndex: 1, generationSnapshot: null, storagePath: `outputs/${project.id}/seed.png`, hash: "hash-1" });
  return { provider, project, output };
}

describe("layer plan & layer exports", () => {
  it("layer-plan 入队 LAYER_PLAN 任务并按指纹复用同一方案", async () => {
    const { project, output } = seedLayerProject(null);
    const first = await app.inject({ method: "POST", url: `/api/v1/outputs/${output.id}/layer-plan`, payload: {} });
    expect(first.statusCode).toBe(202);
    const plan = first.json<{ id: string; status: string; outputHash: string }>();
    expect(plan).toMatchObject({ status: "QUEUED", outputHash: "hash-1", projectId: project.id, outputId: output.id });
    expect(vi.mocked(enqueue).mock.calls.some(([, payload]) => payload.kind === "layer_plan")).toBe(true);

    const second = await app.inject({ method: "POST", url: `/api/v1/outputs/${output.id}/layer-plan`, payload: {} });
    expect(second.statusCode).toBe(202);
    expect(second.json<{ id: string }>().id).toBe(plan.id);
  });

  it("切换推理模型后重新识别不复用旧方案，并按新模型记录任务快照", async () => {
    const { project, output } = seedLayerProject(null);
    const first = await app.inject({ method: "POST", url: `/api/v1/outputs/${output.id}/layer-plan`, payload: {} });
    expect(first.statusCode).toBe(202);
    const firstPlan = first.json<{ id: string }>();
    // 识别成功后，同模型且未要求重新识别时复用旧方案
    repository.updateLayerPlan(firstPlan.id, { status: "SUCCEEDED", elements: [{ id: "el-1", name: "瓶子", source: "auto", bbox: null }] });
    const reuse = await app.inject({ method: "POST", url: `/api/v1/outputs/${output.id}/layer-plan`, payload: {} });
    expect(reuse.json<{ id: string }>().id).toBe(firstPlan.id);

    // 切换推理模型后指纹不同：不复用旧方案，并让任务快照记录新模型
    repository.updateProject(project.id, { reasoningModelId: "reasoner-2" });
    const switched = await app.inject({ method: "POST", url: `/api/v1/outputs/${output.id}/layer-plan`, payload: {} });
    expect(switched.statusCode).toBe(202);
    const switchedPlan = switched.json<{ id: string }>();
    expect(switchedPlan.id).not.toBe(firstPlan.id);
    const snapshotJob = repository.getJob(repository.getLayerPlan(switchedPlan.id)!.jobId);
    expect(snapshotJob).toMatchObject({ providerId: project.reasoningProviderId, modelId: "reasoner-2" });
  });

  it("layer-plan 对不存在的 output 返回 404", async () => {
    const response = await app.inject({ method: "POST", url: `/api/v1/outputs/${randomUUID()}/layer-plan`, payload: {} });
    expect(response.statusCode).toBe(404);
  });

  it("layer-exports 在缺少分割模型或识别方案时拒绝", async () => {
    const withoutModel = seedLayerProject(null);
    const noModel = await app.inject({ method: "POST", url: `/api/v1/outputs/${withoutModel.output.id}/layer-exports`, payload: { elements: [{ id: "a", name: "瓶子", source: "auto" }] } });
    expect(noModel.statusCode).toBe(422);
    expect(noModel.json<{ error: { code: string } }>().error.code).toBe("PROVIDER_NOT_CONFIGURED");

    const configured = seedLayerProject("sam-3");
    const noPlan = await app.inject({ method: "POST", url: `/api/v1/outputs/${configured.output.id}/layer-exports`, payload: { elements: [{ id: "a", name: "瓶子", source: "auto" }] } });
    expect(noPlan.statusCode).toBe(409);
  });

  it("layer-exports 允许画框/提示词元素免识别方案，但画框元素必须携带 bbox", async () => {
    const { output } = seedLayerProject("sam-3");

    const manualOnly = await app.inject({ method: "POST", url: `/api/v1/outputs/${output.id}/layer-exports`, payload: { elements: [{ id: "m-1", name: "自定义", source: "manual", bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 } }] } });
    expect(manualOnly.statusCode).toBe(202);
    expect(manualOnly.json<{ layerExport: { planId: string | null; status: string } }>().layerExport).toMatchObject({ planId: null, status: "QUEUED" });

    const promptOnly = await app.inject({ method: "POST", url: `/api/v1/outputs/${output.id}/layer-exports`, payload: { elements: [{ id: "p-1", name: "标题", source: "prompt" }] } });
    expect(promptOnly.statusCode).toBe(202);

    const manualWithoutBbox = await app.inject({ method: "POST", url: `/api/v1/outputs/${output.id}/layer-exports`, payload: { elements: [{ id: "m-1", name: "背景", source: "manual" }] } });
    expect(manualWithoutBbox.statusCode).toBe(400);
  });

  it("layer-exports 的 auto 元素必须引用所属识别方案中的元素", async () => {
    const { project, output } = seedLayerProject("sam-3");
    const plan = repository.createLayerPlan({ projectId: project.id, outputId: output.id, jobId: randomUUID(), outputHash: "hash-1", status: "SUCCEEDED", elements: [{ id: "el-1", name: "瓶子", source: "auto", bbox: null }], error: null });

    const unknownAuto = await app.inject({ method: "POST", url: `/api/v1/outputs/${output.id}/layer-exports`, payload: { planId: plan.id, elements: [{ id: "el-x", name: "不存在", source: "auto" }] } });
    expect(unknownAuto.statusCode).toBe(409);

    // auto 元素引用方案局部 id，必须携带其所属 planId；重识别后旧选择不得静默套用到新方案
    const stalePlan = await app.inject({ method: "POST", url: `/api/v1/outputs/${output.id}/layer-exports`, payload: { planId: randomUUID(), elements: [{ id: "el-1", name: "瓶子", source: "auto" }] } });
    expect(stalePlan.statusCode).toBe(409);
  });

  it("layer-exports 成功后复用指纹并按时间倒序列出历史", async () => {
    const { project, output } = seedLayerProject("sam-3");
    const plan = repository.createLayerPlan({ projectId: project.id, outputId: output.id, jobId: randomUUID(), outputHash: "hash-1", status: "SUCCEEDED", elements: [{ id: "el-1", name: "瓶子", source: "auto", bbox: null }], error: null });
    const payload = { planId: plan.id, elements: [{ id: "el-1", name: "瓶子", source: "auto" }, { id: "m-1", name: "自定义", source: "manual", bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 } }] };

    const valid = await app.inject({ method: "POST", url: `/api/v1/outputs/${output.id}/layer-exports`, payload });
    expect(valid.statusCode).toBe(202);
    const bundle = valid.json<{ job: { type: string }; layerExport: { id: string; planId: string; includeBackground: boolean; status: string } }>();
    expect(bundle.job.type).toBe("LAYER_EXPORT");
    expect(bundle.layerExport).toMatchObject({ planId: plan.id, includeBackground: true, status: "QUEUED" });
    expect(vi.mocked(enqueue).mock.calls.some(([, payload]) => payload.kind === "layer_export")).toBe(true);

    const duplicate = await app.inject({ method: "POST", url: `/api/v1/outputs/${output.id}/layer-exports`, payload });
    expect(duplicate.statusCode).toBe(202);
    expect(duplicate.json<{ layerExport: { id: string } }>().layerExport.id).toBe(bundle.layerExport.id);

    const another = await app.inject({ method: "POST", url: `/api/v1/outputs/${output.id}/layer-exports`, payload: { elements: [{ id: "p-9", name: "标题", source: "prompt" }] } });
    expect(another.statusCode).toBe(202);
    const history = await app.inject({ method: "GET", url: `/api/v1/outputs/${output.id}/layer-exports/history` });
    expect(history.statusCode).toBe(200);
    const listed = history.json<{ exports: Array<{ id: string; psdDownloadUrl: string | null; layerFiles: Array<{ downloadUrl: string }> | null }> }>().exports;
    expect(listed).toHaveLength(2);
    expect(listed[0].id).toBe(another.json<{ layerExport: { id: string } }>().layerExport.id);
    // 未完成的导出没有产物：下载链接为空且不暴露存储路径
    expect(listed.every((item) => item.psdDownloadUrl === null)).toBe(true);

    const missingHistory = await app.inject({ method: "GET", url: `/api/v1/outputs/${randomUUID()}/layer-exports/history` });
    expect(missingHistory.statusCode).toBe(404);
  });

  it("layer-exports 按分割协议限制单次导出元素数量", async () => {
    // 32 是契约层的全局硬上限（SAM 单次最多 32 个对象）；Seedream 协议在路由层进一步收紧到 16
    const sam = seedLayerProject("sam-3");
    const samElements = Array.from({ length: 33 }, (_, index) => ({ id: `p-${index}`, name: `元素${index}`, source: "prompt" as const }));
    const rejectedSam = await app.inject({ method: "POST", url: `/api/v1/outputs/${sam.output.id}/layer-exports`, payload: { elements: samElements } });
    expect(rejectedSam.statusCode).toBe(400);

    // Seedream 图层拆分单次最多输出 16 个图层，上限比 SAM 协议更紧
    const seedream = seedLayerProject("layerize");
    const seedreamElements = Array.from({ length: 17 }, (_, index) => ({ id: `p-${index}`, name: `元素${index}`, source: "prompt" as const }));
    const rejectedSeedream = await app.inject({ method: "POST", url: `/api/v1/outputs/${seedream.output.id}/layer-exports`, payload: { elements: seedreamElements } });
    expect(rejectedSeedream.statusCode).toBe(400);
    expect(rejectedSeedream.json<{ error: { message: string } }>().error.message).toContain("16");

    const allowedSeedream = await app.inject({ method: "POST", url: `/api/v1/outputs/${seedream.output.id}/layer-exports`, payload: { elements: seedreamElements.slice(0, 16) } });
    expect(allowedSeedream.statusCode).toBe(202);
  });

  it("切换分割模型后不复用旧导出，并按新模型记录任务快照", async () => {
    const { provider, project, output } = seedLayerProject("sam-3");
    const elements = [{ id: "m-1", name: "自定义", source: "manual" as const, bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 } }];
    const first = await app.inject({ method: "POST", url: `/api/v1/outputs/${output.id}/layer-exports`, payload: { elements } });
    expect(first.statusCode).toBe(202);
    const firstExport = first.json<{ layerExport: { id: string } }>().layerExport;

    // 同一分割模型重复提交复用同一导出记录（指纹命中）
    const duplicate = await app.inject({ method: "POST", url: `/api/v1/outputs/${output.id}/layer-exports`, payload: { elements } });
    expect(duplicate.json<{ layerExport: { id: string } }>().layerExport.id).toBe(firstExport.id);

    // 切换到另一协议的分割模型：指纹不同必须新建导出，且任务快照使用新模型而非执行时项目配置
    repository.updateProject(project.id, { segmentationModel: { providerId: provider.id, modelId: "layerize", protocol: "seedream_layerize" } });
    const switched = await app.inject({ method: "POST", url: `/api/v1/outputs/${output.id}/layer-exports`, payload: { elements } });
    expect(switched.statusCode).toBe(202);
    const switchedExport = switched.json<{ job: { providerId: string; modelId: string }; layerExport: { id: string } }>();
    expect(switchedExport.layerExport.id).not.toBe(firstExport.id);
    expect(switchedExport.job).toMatchObject({ providerId: provider.id, modelId: "layerize" });
  });

  it("重试分层任务时为新建任务重建对应的分层记录", async () => {
    const { project, output } = seedLayerProject("sam-3");

    // LAYER_PLAN：重试后新任务必须关联新的 LayerPlan，否则 Worker 按 jobId 找不到记录
    const planJob = repository.createJob({ id: randomUUID(), projectId: project.id, storyboardItemId: null, type: "LAYER_PLAN", input: { outputId: output.id }, providerId: project.reasoningProviderId, modelId: "reasoner" });
    repository.updateJob(planJob.id, { status: "FAILED", error: { message: "vision failed" } });
    const plan = repository.createLayerPlan({ projectId: project.id, outputId: output.id, jobId: planJob.id, outputHash: output.hash, status: "FAILED", elements: [], error: { message: "vision failed" } });
    const planRetry = await app.inject({ method: "POST", url: `/api/v1/jobs/${planJob.id}/retry` });
    expect(planRetry.statusCode).toBe(202);
    expect(repository.getLayerPlanByJobId(planRetry.json<{ id: string }>().id)).toMatchObject({ outputId: output.id, status: "QUEUED" });

    // LAYER_EXPORT：重试后同样重建导出记录并保留原 planId 与背景选项
    const exportJob = repository.createJob({ id: randomUUID(), projectId: project.id, storyboardItemId: null, type: "LAYER_EXPORT", input: { outputId: output.id, planId: plan.id, includeBackground: false, elements: [{ id: "m-1", name: "自定义", source: "manual", bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 } }] }, providerId: project.segmentationModel!.providerId, modelId: project.segmentationModel!.modelId });
    repository.updateJob(exportJob.id, { status: "FAILED", error: { message: "provider failed" } });
    repository.createLayerExport({ projectId: project.id, outputId: output.id, planId: plan.id, jobId: exportJob.id, status: "FAILED", includeBackground: false, psdStoragePath: null, layerFiles: null, error: { message: "provider failed" } });
    const exportRetry = await app.inject({ method: "POST", url: `/api/v1/jobs/${exportJob.id}/retry` });
    expect(exportRetry.statusCode).toBe(202);
    expect(repository.getLayerExportByJobId(exportRetry.json<{ id: string }>().id)).toMatchObject({ planId: plan.id, includeBackground: false, status: "QUEUED" });
  });
});

describe("POST /api/v1/models 规格互斥校验", () => {
  it("接受自洽规格，拒绝互斥组合并回传字段路径", async () => {
    const accepted = await app.inject({ method: "POST", url: "/api/v1/models", payload: { name: "小满", spec: MODEL_SPEC_DEFAULTS } });
    expect(accepted.statusCode).toBe(201);

    // 短发配高盘发：schema 形状合法，但编译出来会是自相矛盾的提示词。
    const rejected = await app.inject({
      method: "POST",
      url: "/api/v1/models",
      payload: { name: "矛盾", spec: { ...MODEL_SPEC_DEFAULTS, hairLength: "CROP", hairstyle: "HIGH_BUN" } },
    });
    expect(rejected.statusCode).toBe(400);
    // 错误体统一为 { error: { code, message, details } }，details 带字段路径便于前端定位。
    const { error } = rejected.json() as { error: { code: string; message: string; details: Array<{ path: string }> } };
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.message).toContain("互斥");
    expect(error.details.map((detail) => detail.path)).toContain("/spec/hairstyle");
    expect(repository.listModels()).toHaveLength(1);
  });
});

describe("PATCH /api/v1/models/:modelId 局部更新", () => {
  it("只改一个字段时其余字段原样保留", async () => {
    const created = await app.inject({ method: "POST", url: "/api/v1/models", payload: { name: "小满", spec: MODEL_SPEC_DEFAULTS, notes: "甜酷风" } });
    const id = created.json<{ id: string }>().id;

    // 只改名：漏传的 spec/notes 必须保留，不能被 undefined 覆盖成 NULL（会撞 NOT NULL 约束变 500）。
    const renamed = await app.inject({ method: "PATCH", url: `/api/v1/models/${id}`, payload: { name: "小满 2.0" } });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ name: "小满 2.0", notes: "甜酷风", spec: MODEL_SPEC_DEFAULTS });

    // 只清空备注：空串是合法的清空操作，名称与规格不受影响。
    const cleared = await app.inject({ method: "PATCH", url: `/api/v1/models/${id}`, payload: { notes: "" } });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({ name: "小满 2.0", notes: "", spec: MODEL_SPEC_DEFAULTS });

    // 只改规格：互斥校验照旧生效，且失败不落库。
    const conflicting = await app.inject({
      method: "PATCH",
      url: `/api/v1/models/${id}`,
      payload: { spec: { ...MODEL_SPEC_DEFAULTS, hairLength: "CROP", hairstyle: "HIGH_BUN" } },
    });
    expect(conflicting.statusCode).toBe(400);
    expect(repository.getModel(id)).toMatchObject({ notes: "", spec: MODEL_SPEC_DEFAULTS });
  });
});

describe("模特删除的文件级联清理", () => {
  // 与 buildApi 共享同一 dataDir：端点与断言看到同一份磁盘真相
  const store = () => new LocalAssetStore(dataDir);

  async function seedModelWithFiles(name: string) {
    const model = repository.createModel({ name, spec: MODEL_SPEC_DEFAULTS, notes: "" });
    const face = await store().putModelReferenceFace(model.id, "face.png", Buffer.from(`face:${model.id}`));
    repository.setModelReferenceFace(model.id, face.path, face.hash);
    // model_portraits.job_id 有外键：定妆照落库前先建真实任务行
    const job = repository.createJob({ id: randomUUID(), projectId: null, storyboardItemId: null, type: "MODEL_CAST", input: { modelId: model.id }, providerId: "provider-x", modelId: "image-x" });
    const cast = await store().putModelPortrait(model.id, job.id, Buffer.from(`cast:${model.id}`));
    const portrait = repository.createModelPortrait({ modelId: model.id, jobId: job.id, storagePath: cast.path, hash: cast.hash, width: null, height: null, providerId: "provider-x", imageModelId: "image-x", aspectRatio: "1:1" });
    return { model, face, portrait };
  }

  it("删除模特时级联清除参考脸与全部定妆照文件，且不影响其他模特", async () => {
    const first = await seedModelWithFiles("小满");
    const second = await seedModelWithFiles("小杏");

    const response = await app.inject({ method: "DELETE", url: `/api/v1/models/${first.model.id}` });
    expect(response.statusCode).toBe(204);

    expect(repository.getModel(first.model.id)).toBeUndefined();
    expect(repository.listModelPortraits(first.model.id)).toHaveLength(0);
    const disk = store();
    await expect(disk.exists(first.face.path)).resolves.toBe(false);
    await expect(disk.exists(first.portrait.storagePath)).resolves.toBe(false);
    await expect(disk.exists(second.face.path)).resolves.toBe(true);
    await expect(disk.exists(second.portrait.storagePath)).resolves.toBe(true);
  });

  it("清除参考脸时同时删除文件并置空模特记录", async () => {
    const { model, face } = await seedModelWithFiles("小满");
    const response = await app.inject({ method: "DELETE", url: `/api/v1/models/${model.id}/reference-face` });
    expect(response.statusCode).toBe(204);
    expect(repository.getModel(model.id)).toMatchObject({ referenceFacePath: null, referenceFaceHash: null });
    await expect(store().exists(face.path)).resolves.toBe(false);
  });

  it("删除单张定妆照时同时删除其 PNG 文件", async () => {
    const { model, portrait } = await seedModelWithFiles("小满");
    const response = await app.inject({ method: "DELETE", url: `/api/v1/model-portraits/${portrait.id}` });
    expect(response.statusCode).toBe(204);
    expect(repository.getModelPortrait(portrait.id)).toBeUndefined();
    await expect(store().exists(portrait.storagePath)).resolves.toBe(false);
    expect(repository.getModel(model.id)).toBeDefined();
  });
});

describe("GET /api/v1/suites 分页与筛选", () => {
  const importedSuite = {
    name: "接口导入套图",
    category: { l1: "测试专用品类", l2: "接口护理", leaf: "接口洁面乳" },
    styleLock: { lockText: "柔光白底，暖米色台面，左上主光" },
    shots: [{ shotId: "shot-1", order: 1, shotRole: "HERO" as const, displayName: "主图", promptTemplate: "hero {product}" }]
  };

  it("返回 items/nextCursor/total/l1Counts，且 l1Counts 合计等于 total", async () => {
    const response = await app.inject({ method: "GET", url: "/api/v1/suites" });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ items: Array<{ id: string }>; nextCursor: string | null; total: number; l1Counts: Record<string, number> }>();
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.total).toBeGreaterThanOrEqual(body.items.length);
    expect(Object.values(body.l1Counts).reduce((sum, count) => sum + count, 0)).toBe(body.total);
  });

  it("limit + cursor 逐页取完全部套图且不重复", async () => {
    const first = await app.inject({ method: "GET", url: "/api/v1/suites?limit=1" });
    const firstBody = first.json<{ items: Array<{ id: string }>; nextCursor: string | null; total: number }>();
    expect(firstBody.items).toHaveLength(1);

    const seen = [firstBody.items[0].id];
    let cursor = firstBody.nextCursor;
    while (cursor) {
      const page = await app.inject({ method: "GET", url: `/api/v1/suites?limit=1&cursor=${encodeURIComponent(cursor)}` });
      const body = page.json<{ items: Array<{ id: string }>; nextCursor: string | null }>();
      seen.push(...body.items.map((item) => item.id));
      expect(seen.length).toBeLessThanOrEqual(firstBody.total);
      cursor = body.nextCursor;
    }
    expect(new Set(seen).size).toBe(firstBody.total);
  });

  it("q/l1 过滤只改变返回项，total 与 l1Counts 保持来源区间口径", async () => {
    const all = (await app.inject({ method: "GET", url: "/api/v1/suites" }))
      .json<{ items: Array<{ id: string; name: string; category: { l1: string } }>; total: number; l1Counts: Record<string, number> }>();
    const target = all.items[0];

    const byL1 = (await app.inject({ method: "GET", url: `/api/v1/suites?l1=${encodeURIComponent(target.category.l1)}` }))
      .json<{ items: Array<{ category: { l1: string } }>; total: number; l1Counts: Record<string, number> }>();
    expect(byL1.items.length).toBe(all.l1Counts[target.category.l1]);
    expect(byL1.items.every((item) => item.category.l1 === target.category.l1)).toBe(true);
    expect(byL1.total).toBe(all.total);
    expect(byL1.l1Counts).toEqual(all.l1Counts);

    const byKeyword = (await app.inject({ method: "GET", url: `/api/v1/suites?q=${encodeURIComponent(target.name.slice(1, 4))}` }))
      .json<{ items: Array<{ id: string }>; total: number }>();
    expect(byKeyword.items.map((item) => item.id)).toContain(target.id);
    expect(byKeyword.total).toBe(all.total);
  });

  it("ids 精确回读忽略未知 ID 并绕过分页", async () => {
    const all = (await app.inject({ method: "GET", url: "/api/v1/suites" })).json<{ items: Array<{ id: string }> }>();
    const [first, second] = all.items;
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/suites?ids=${encodeURIComponent(`${second.id},${first.id},suite-ghost`)}&limit=1`
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ items: Array<{ id: string }>; nextCursor: string | null }>();
    expect(body.items.map((item) => item.id).sort()).toEqual([first.id, second.id].sort());
    expect(body.nextCursor).toBeNull();

    const tooMany = await app.inject({ method: "GET", url: `/api/v1/suites?ids=${Array.from({ length: 25 }, (_, index) => `suite-${index}`).join(",")}` });
    expect(tooMany.statusCode).toBe(400);
  });

  it("导入与删除立即反映到列表，不需要额外 refresh", async () => {
    const before = (await app.inject({ method: "GET", url: "/api/v1/suites" })).json<{ total: number }>();

    const created = await app.inject({ method: "POST", url: "/api/v1/suites", payload: importedSuite });
    expect(created.statusCode).toBe(201);
    const suiteId = created.json<{ id: string }>().id;

    // 内置套图数量远超单页，用导入套图的专用品类过滤定位，不依赖默认首页位置。
    const afterInsert = (await app.inject({ method: "GET", url: "/api/v1/suites", query: { l1: "测试专用品类" } }))
      .json<{ items: Array<{ id: string }>; total: number; l1Counts: Record<string, number> }>();
    expect(afterInsert.total).toBe(before.total + 1);
    expect(afterInsert.l1Counts["测试专用品类"]).toBe(1);
    expect(afterInsert.items.some((item) => item.id === suiteId)).toBe(true);

    const deleted = await app.inject({ method: "DELETE", url: `/api/v1/suites/${suiteId}` });
    expect(deleted.statusCode).toBe(204);
    const afterDelete = (await app.inject({ method: "GET", url: "/api/v1/suites", query: { l1: "测试专用品类" } }))
      .json<{ items: Array<{ id: string }>; total: number; l1Counts: Record<string, number> }>();
    expect(afterDelete.total).toBe(before.total);
    expect(afterDelete.l1Counts["测试专用品类"]).toBeUndefined();
    expect(afterDelete.items.some((item) => item.id === suiteId)).toBe(false);

    // 已删除的游标按“已到底”处理：宁可少一页，也不要重复或死循环
    const stale = await app.inject({ method: "GET", url: `/api/v1/suites?limit=1&cursor=${Buffer.from(suiteId, "utf8").toString("base64url")}` });
    expect(stale.statusCode).toBe(200);
    expect(stale.json<{ items: unknown[]; nextCursor: string | null }>()).toMatchObject({ items: [], nextCursor: null });

    expect((await app.inject({ method: "DELETE", url: `/api/v1/suites/${suiteId}` })).statusCode).toBe(409);
  });

  it("origin 收窄列表与品类计数，originCounts 报全库库存，未知取值报 400", async () => {
    const created = await app.inject({ method: "POST", url: "/api/v1/suites", payload: { ...importedSuite, name: "来源筛选导入套图" } });
    expect(created.statusCode).toBe(201);
    const suiteId = created.json<{ id: string }>().id;

    try {
      const all = (await app.inject({ method: "GET", url: "/api/v1/suites" }))
        .json<{ total: number; originCounts: { builtin: number; user: number } }>();
      expect(all.originCounts.builtin + all.originCounts.user).toBe(all.total);

      const user = (await app.inject({ method: "GET", url: "/api/v1/suites", query: { origin: "user" } }))
        .json<{ items: Array<{ id: string; origin: string }>; total: number; l1Counts: Record<string, number> }>();
      expect(user.total).toBe(all.originCounts.user);
      expect(user.items.every((item) => item.origin === "user")).toBe(true);
      expect(user.items.some((item) => item.id === suiteId)).toBe(true);
      expect(user.l1Counts["测试专用品类"]).toBeGreaterThanOrEqual(1);

      const builtin = (await app.inject({ method: "GET", url: "/api/v1/suites", query: { origin: "builtin", limit: "5" } }))
        .json<{ items: Array<{ origin: string }>; total: number }>();
      expect(builtin.total).toBe(all.originCounts.builtin);
      expect(builtin.items.every((item) => item.origin === "builtin")).toBe(true);

      expect((await app.inject({ method: "GET", url: "/api/v1/suites?origin=USER" })).statusCode).toBe(400);
    } finally {
      await app.inject({ method: "DELETE", url: `/api/v1/suites/${suiteId}` });
    }
  });

  it("POST /suites/refresh 返回首页且形状与列表一致", async () => {
    const response = await app.inject({ method: "POST", url: "/api/v1/suites/refresh" });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ items: unknown[]; nextCursor: string | null; total: number; l1Counts: Record<string, number> }>();
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.total).toBeGreaterThanOrEqual(body.items.length);
    expect(Object.values(body.l1Counts).reduce((sum, count) => sum + count, 0)).toBe(body.total);
  });
});

describe("Provider 地址与密钥绑定", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("地址路径发生变化时，获取模型和保存都必须重新填写密钥", async () => {
    const provider = saveProvider();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const baseUrl = "https://example.test/v2";
    const discovery = await app.inject({ method: "POST", url: "/api/v1/providers/discover-models", payload: { providerId: provider.id, baseUrl } });
    const update = await app.inject({ method: "PATCH", url: `/api/v1/providers/${provider.id}`, payload: { baseUrl } });
    expect([discovery.statusCode, update.statusCode]).toEqual([400, 400]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(repository.getProvider(provider.id)).toEqual(provider);
  });

  it("仅增减末尾斜杠时沿用原地址和密钥，额外路径分隔符仍要求密钥", async () => {
    for (const suffix of ["", "/"]) {
      const baseUrl = "https://example.test/v1";
      const provider = repository.saveProvider({ ...saveProvider(), baseUrl: baseUrl + suffix });
      const update = (url: string) => app.inject({ method: "PATCH", url: `/api/v1/providers/${provider.id}`, payload: { baseUrl: url } });
      expect((await update(baseUrl + (suffix ? "" : "/"))).statusCode).toBe(200);
      expect((await update(baseUrl + "//")).statusCode).toBe(400);
      expect(repository.getProvider(provider.id)).toMatchObject({ baseUrl: provider.baseUrl, encryptedApiKey: provider.encryptedApiKey });
    }
  });

  it("新地址可用新密钥预览，保存后可在该地址复用", async () => {
    const provider = saveProvider();
    const connection = { baseUrl: "https://new.test/v1", apiKey: "replacement" };
    const fetchMock = vi.fn(async (_url: URL, _init?: RequestInit) => Response.json({ data: [{ id: "m" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const discover = (payload: object) => app.inject({ method: "POST", url: "/api/v1/providers/discover-models", payload: { providerId: provider.id, ...payload } });
    expect((await discover(connection)).statusCode).toBe(200);
    expect(repository.getProvider(provider.id)).toEqual(provider);
    const update = await app.inject({ method: "PATCH", url: `/api/v1/providers/${provider.id}`, payload: connection });
    expect(update.statusCode).toBe(200);
    expect((await discover({ baseUrl: connection.baseUrl + "/" })).statusCode).toBe(200);
    expect(fetchMock.mock.calls.map(([url, init]) => [String(url), new Headers(init?.headers).get("authorization")]))
      .toEqual(Array(2).fill(["https://new.test/v1/models", "Bearer replacement"]));
  });
});

describe("POST /api/v1/providers/discover-models", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("providerId 与 baseUrl+apiKey 都缺失时返回 400", async () => {
    const response = await app.inject({ method: "POST", url: "/api/v1/providers/discover-models", payload: {} });
    expect(response.statusCode).toBe(400);
  });

  it("仅凭 providerId 时使用存储 baseUrl 与解密后的密钥", async () => {
    // 经 POST /providers 创建，密钥走真实加密；saveProvider 助手塞的占位密文无法解密
    const created = await app.inject({ method: "POST", url: "/api/v1/providers", payload: { name: "gateway", baseUrl: "https://stored.test/v1", reasoningProtocol: "openai", apiKey: "stored-key", models: [{ id: "m", supportsVision: false, supportsThinking: false, supportsTools: false, supportsStructuredOutput: false, imageApiKind: null }] } });
    const providerId = created.json<{ id: string }>().id;
    const fetchMock = vi.fn(async (_url: URL, _init?: RequestInit) => new Response(JSON.stringify({ data: [{ id: "stored-model" }] }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await app.inject({ method: "POST", url: "/api/v1/providers/discover-models", payload: { providerId } });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ models: ["stored-model"] });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://stored.test/v1/models");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer stored-key");
  });

  it("未知 providerId 返回 404", async () => {
    const response = await app.inject({ method: "POST", url: "/api/v1/providers/discover-models", payload: { providerId: randomUUID() } });
    expect(response.statusCode).toBe(404);
  });
});

describe("segmentation model declarations & refs", () => {
  function seedSegmentationProvider() {
    const provider = saveProvider([
      ...DEFAULT_MODELS,
      { id: "sam-3", supportsVision: false, supportsThinking: false, supportsTools: false, supportsStructuredOutput: false, imageApiKind: null, segmentationProtocol: "fal" }
    ]);
    const project = makeProject(provider.id, { name: "seg-cup", segmentationModel: null });
    return { provider, project };
  }

  it("同一模型不能同时声明生图与分割能力", async () => {
    const response = await app.inject({
      method: "POST", url: "/api/v1/providers",
      payload: { name: "dup", baseUrl: "https://example.test/v1", reasoningProtocol: "openai", apiKey: "k", models: [{ id: "both", supportsVision: false, supportsThinking: false, supportsTools: false, supportsStructuredOutput: false, imageApiKind: "openai_images", segmentationProtocol: "fal" }] }
    });
    expect(response.statusCode).toBe(400);
  });

  it("PATCH /projects/:id 校验分割引用：未声明 400、非分割 422、协议不匹配 400、声明模型派生协议", async () => {
    const { provider, project } = seedSegmentationProvider();
    const undeclared = await app.inject({ method: "PATCH", url: `/api/v1/projects/${project.id}`, payload: { segmentationModel: { providerId: provider.id, modelId: "unknown" } } });
    expect(undeclared.statusCode).toBe(400);

    const notSegmentation = await app.inject({ method: "PATCH", url: `/api/v1/projects/${project.id}`, payload: { segmentationModel: { providerId: provider.id, modelId: "reasoner" } } });
    expect(notSegmentation.statusCode).toBe(422);
    expect(notSegmentation.json<{ error: { code: string } }>().error.code).toBe("CAPABILITY_UNSUPPORTED");

    const mismatched = await app.inject({ method: "PATCH", url: `/api/v1/projects/${project.id}`, payload: { segmentationModel: { providerId: provider.id, modelId: "sam-3", protocol: "seedream_layerize" } } });
    expect(mismatched.statusCode).toBe(400);

    const ok = await app.inject({ method: "PATCH", url: `/api/v1/projects/${project.id}`, payload: { segmentationModel: { providerId: provider.id, modelId: "sam-3" } } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json<{ segmentationModel: { providerId: string; modelId: string; protocol: string } }>().segmentationModel)
      .toEqual({ providerId: provider.id, modelId: "sam-3", protocol: "fal" });
  });

  it("provider test kind=segmentation 拒绝未声明分割协议的模型", async () => {
    const { provider } = seedSegmentationProvider();
    const unsupported = await app.inject({ method: "POST", url: `/api/v1/providers/${provider.id}/test`, payload: { modelId: "reasoner", kind: "segmentation" } });
    expect(unsupported.statusCode).toBe(422);
    expect(unsupported.json<{ error: { code: string } }>().error.code).toBe("CAPABILITY_UNSUPPORTED");

    const unknown = await app.inject({ method: "POST", url: `/api/v1/providers/${provider.id}/test`, payload: { modelId: "ghost", kind: "segmentation" } });
    expect(unknown.statusCode).toBe(400);
  });
});

describe("项目提示词语种 promptLanguage", () => {
  it("创建缺省为 CHINESE，可改为 ENGLISH，非法取值返回 400", async () => {
    const provider = saveProvider();
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/projects",
      payload: { name: "cup", reasoningProviderId: provider.id, reasoningModelId: "reasoner", imageProviderId: provider.id, imageModelId: "image", defaultMode: "CREATIVE" },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ promptLanguage: "CHINESE" });

    const projectId = created.json<{ id: string }>().id;
    const patched = await app.inject({ method: "PATCH", url: `/api/v1/projects/${projectId}`, payload: { promptLanguage: "ENGLISH" } });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ promptLanguage: "ENGLISH" });
    expect(repository.getProject(projectId)?.promptLanguage).toBe("ENGLISH");

    const invalid = await app.inject({ method: "PATCH", url: `/api/v1/projects/${projectId}`, payload: { promptLanguage: "FRENCH" } });
    expect(invalid.statusCode).toBe(400);
  });
});

describe("DELETE /api/v1/projects/:projectId 路径穿越防御", () => {
  it.each(["..", encodeURIComponent("../evil"), encodeURIComponent("C:\Windows")])("拒绝非 UUID 的项目 ID：%s", async (encoded) => {
    // 与被测 API 共享 dataDir：穿越参数若抵达存储层会删除目录内容，这里预置一个受害者文件
    const store = new LocalAssetStore(dataDir);
    await store.initialize();
    const victim = await store.putAsset("victim", "keep.png", Buffer.from("victim"));
    const response = await app.inject({ method: "DELETE", url: `/api/v1/projects/${encoded}` });
    // 字面 ".." 段在路由层就被 404 掉，其余形态到达处理器后返回 400；不变量都是不触达存储层
    expect([400, 404]).toContain(response.statusCode);
    await expect(store.exists(victim.path)).resolves.toBe(true);
  });
});

describe("CORS 来源白名单", () => {
  it("未配置时只允许本机 dev server 来源，任意站点不带 allow-origin", async () => {
    const trusted = await app.inject({ method: "GET", url: "/health", headers: { origin: "http://localhost:5173" } });
    expect(trusted.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    const untrusted = await app.inject({ method: "GET", url: "/health", headers: { origin: "https://untrusted.example" } });
    expect(untrusted.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("通配符与非 origin 形态在启动时失败", () => {
    expect(() => resolveCorsOrigins(["*"])).toThrow();
    expect(() => resolveCorsOrigins(["https://untrusted.example/path"])).toThrow();
    expect(() => resolveCorsOrigins(["ftp://untrusted.example"])).toThrow();
    expect(() => resolveCorsOrigins([])).toThrow();
    expect(resolveCorsOrigins(["https://console.example.com"])).toEqual(["https://console.example.com"]);
  });
});

describe("入队失败的任务状态", () => {
  it("入队抛错时任务落为 FAILED(QUEUE_UNAVAILABLE)，相同请求不再复用坏任务", async () => {
    const project = seedProject("queue-down");
    vi.mocked(enqueue).mockRejectedValueOnce(new Error("redis down"));
    const failed = await app.inject({ method: "POST", url: `/api/v1/projects/${project.id}/planning-jobs`, payload: {} });
    expect(failed.statusCode).toBe(503);
    expect(failed.json<{ error: { code: string } }>().error.code).toBe("QUEUE_UNAVAILABLE");
    const failedJob = repository.listJobs(project.id)[0];
    expect(failedJob).toMatchObject({ status: "FAILED", retryable: true });
    expect(failedJob.error).toMatchObject({ code: "QUEUE_UNAVAILABLE" });

    const retried = await app.inject({ method: "POST", url: `/api/v1/projects/${project.id}/planning-jobs`, payload: {} });
    expect(retried.statusCode).toBe(202);
    expect(retried.json<{ id: string }>().id).not.toBe(failedJob.id);
  });

  it("入队失败不波及按指纹复用的既有任务", async () => {
    // 生成批次里新旧任务混合：入队失败只允许落终态本次新建的任务
    const project = seedProject("reuse-safe");
    repository.saveStoryboard(project.id, "", "CONFIRMED", [
      {
        assetType: "hero-image",
        displayName: "首图",
        shotRole: null,
        templateVariant: null,
        candidateCount: 1,
        referencedAssets: [],
        mode: "CREATIVE",
        status: "DRAFT",
        promptInstruction: "hero",
        compiledPrompt: null,
        factClaims: [],
        riskFlags: [],
        sortOrder: 0,
      },
      {
        assetType: "lifestyle-scene",
        displayName: "场景图",
        shotRole: null,
        templateVariant: null,
        candidateCount: 1,
        referencedAssets: [],
        mode: "CREATIVE",
        status: "DRAFT",
        promptInstruction: "scene",
        compiledPrompt: null,
        factClaims: [],
        riskFlags: [],
        sortOrder: 1,
      },
    ]);
    const itemsAll = repository.listStoryboardItems(project.id);

    const first = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/generation-jobs`,
      payload: { storyboardItemIds: [itemsAll[0].id], revision: "initial" },
    });
    expect(first.statusCode).toBe(202);
    const reusedJobId = first.json<{ jobs: Array<{ id: string }> }>().jobs[0].id;

    vi.mocked(enqueue).mockRejectedValueOnce(new Error("redis down"));
    const second = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/generation-jobs`,
      payload: { storyboardItemIds: [itemsAll[0].id, itemsAll[1].id], revision: "initial" },
    });
    expect(second.statusCode).toBe(503);
    // 复用的既有任务保持 QUEUED，新任务落 FAILED(QUEUE_UNAVAILABLE)
    expect(repository.getJob(reusedJobId)).toMatchObject({ status: "QUEUED" });
    const jobs = repository.listJobs(project.id);
    expect(jobs).toHaveLength(2);
    const newJob = jobs.find((job) => job.id !== reusedJobId);
    expect(newJob).toMatchObject({ status: "FAILED" });
    expect(newJob?.error).toMatchObject({ code: "QUEUE_UNAVAILABLE" });
  });
});

/** 确认态分镜：生成入口要求 storyboard.status=CONFIRMED。 */
function seedConfirmedStoryboard(projectId: string) {
  repository.saveStoryboard(projectId, "", "CONFIRMED", [{
    assetType: "hero-image",
    displayName: "首图",
    shotRole: null,
    templateVariant: null,
    candidateCount: 1,
    referencedAssets: [],
    mode: "CREATIVE",
    status: "DRAFT",
    promptInstruction: "hero",
    compiledPrompt: null,
    factClaims: [],
    riskFlags: [],
    sortOrder: 0,
  }]);
  return repository.listStoryboardItems(projectId);
}

describe("POST /api/v1/projects/:projectId/generation-jobs 批次与指纹", () => {
  it("部分 item 无效时整体返回 400 且不留下孤儿任务", async () => {
    const project = seedProject("batch");
    const items = seedConfirmedStoryboard(project.id);
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/generation-jobs`,
      payload: { storyboardItemIds: [items[0].id, randomUUID()], revision: "initial" },
    });
    expect(response.statusCode).toBe(400);
    expect(repository.listJobs(project.id)).toHaveLength(0);
  });

  it("生成指纹纳入有效 Provider/模型：切换 Provider 产生新任务而非复用旧结果", async () => {
    const providerA = saveProvider();
    const project = makeProject(providerA.id);
    const items = seedConfirmedStoryboard(project.id);
    const providerB = saveProvider();

    const initial = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/generation-jobs`,
      payload: { storyboardItemIds: [items[0].id], revision: "initial" },
    });
    expect(initial.statusCode).toBe(202);
    const initialJob = initial.json<{ jobs: Array<{ id: string; providerId: string }> }>().jobs[0];
    expect(initialJob.providerId).toBe(providerA.id);

    const override = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/generation-jobs`,
      payload: { storyboardItemIds: [items[0].id], revision: "initial", generationConfig: { imageModel: { providerId: providerB.id, modelId: "image" } } },
    });
    const overrideJob = override.json<{ jobs: Array<{ id: string; providerId: string }> }>().jobs[0];
    expect(override.statusCode).toBe(202);
    expect(overrideJob.providerId).toBe(providerB.id);
    expect(overrideJob.id).not.toBe(initialJob.id);

    // 相同 Provider 覆盖请求仍按指纹复用，不重复计费
    const repeat = await app.inject({
      method: "POST",
      url: `/api/v1/projects/${project.id}/generation-jobs`,
      payload: { storyboardItemIds: [items[0].id], revision: "initial", generationConfig: { imageModel: { providerId: providerB.id, modelId: "image" } } },
    });
    expect(repeat.json<{ jobs: Array<{ id: string }> }>().jobs[0].id).toBe(overrideJob.id);
  });
});

describe("POST /api/v1/projects/:projectId/export-jobs 长图指纹", () => {
  it("longImage 进任务输入与指纹：改配置产生新任务，相同请求复用", async () => {
    const project = seedProject("export-long-image");
    const items = seedConfirmedStoryboard(project.id);
    const job = repository.createJob({ id: randomUUID(), projectId: project.id, storyboardItemId: null, type: "GENERATE", input: {} });
    const output = repository.createOutput({ projectId: project.id, storyboardItemId: items[0].id, jobId: job.id, candidateIndex: 1, generationSnapshot: null, storagePath: "outputs/seed.png", hash: "hash-1" });

    const plain = await app.inject({ method: "POST", url: `/api/v1/projects/${project.id}/export-jobs`, payload: { outputIds: [output.id] } });
    expect(plain.statusCode).toBe(202);

    // 指纹不含长图配置时会错误复用第一个任务，拿到不含长图的旧包
    const withLongImage = await app.inject({ method: "POST", url: `/api/v1/projects/${project.id}/export-jobs`, payload: { outputIds: [output.id], longImage: { targetWidth: 750, sliceHeight: 960 } } });
    expect(withLongImage.statusCode).toBe(202);
    const bundle = withLongImage.json<{ job: { id: string; input: { longImage: unknown } } }>();
    expect(bundle.job.id).not.toBe(plain.json<{ job: { id: string } }>().job.id);
    expect(bundle.job.input.longImage).toEqual({ targetWidth: 750, sliceHeight: 960 });

    const repeat = await app.inject({ method: "POST", url: `/api/v1/projects/${project.id}/export-jobs`, payload: { outputIds: [output.id], longImage: { targetWidth: 750, sliceHeight: 960 } } });
    expect(repeat.json<{ job: { id: string } }>().job.id).toBe(bundle.job.id);
  });
});

describe("POST /api/v1/projects/:projectId/planning-jobs 规划指纹", () => {
  it("项目规划事实变化后相同请求创建新任务，不复用旧规划", async () => {
    const project = seedProject("revision");
    const first = await app.inject({ method: "POST", url: `/api/v1/projects/${project.id}/planning-jobs`, payload: { planningMode: "AI", requestedTypes: ["hero-image"] } });
    expect(first.statusCode).toBe(202);
    const firstJob = first.json<{ id: string; input: { planningRevision: number } }>();
    expect(firstJob.input.planningRevision).toBe(0);

    repository.updateProject(project.id, { verifiedFacts: ["304 不锈钢"] });

    const second = await app.inject({ method: "POST", url: `/api/v1/projects/${project.id}/planning-jobs`, payload: { planningMode: "AI", requestedTypes: ["hero-image"] } });
    expect(second.statusCode).toBe(202);
    const secondJob = second.json<{ id: string; input: { planningRevision: number } }>();
    expect(secondJob.id).not.toBe(firstJob.id);
    expect(secondJob.input.planningRevision).toBe(1);
  });
});

describe("POST /api/v1/projects/:projectId/storyboard/confirm 版本校验", () => {
  it("过期版本返回 409 并带回当前版本，当前版本可确认", async () => {
    const project = seedProject("confirm");
    seedConfirmedStoryboard(project.id);
    const storyboard = repository.getStoryboard(project.id);
    expect(storyboard).toBeDefined();
    const version = storyboard!.version;

    const stale = await app.inject({ method: "POST", url: `/api/v1/projects/${project.id}/storyboard/confirm`, payload: { version: version + 1 } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json<{ error: { details: Array<{ reason: string }> } }>().error.details).toEqual([{ path: "/version", reason: `expected ${version}` }]);

    const missing = await app.inject({ method: "POST", url: `/api/v1/projects/${project.id}/storyboard/confirm`, payload: {} });
    expect(missing.statusCode).toBe(400);

    const current = await app.inject({ method: "POST", url: `/api/v1/projects/${project.id}/storyboard/confirm`, payload: { version } });
    expect(current.statusCode).toBe(200);
    expect(repository.getStoryboard(project.id)).toMatchObject({ status: "CONFIRMED", version });
  });
});

describe("POST /api/v1/patterns/:patternId/print-pack-jobs 场景版本复用", () => {
  it("SUCCEEDED 包场景版本落后时同指纹新建；当前场景版本的包照常 200 复用", async () => {
    const pattern = seedPattern("stale-scene");
    const first = await app.inject({ method: "POST", url: `/api/v1/patterns/${pattern.id}/print-pack-jobs`, payload: { specId: "mug-11oz-wrap" } });
    expect(first.statusCode).toBe(202);
    const firstJobId = first.json<{ job: { id: string } }>().job.id;

    // 模拟旧场景渲染的已完成包：任务终态 SUCCEEDED，manifest.mockupScene 落后于当前版本
    repository.updateJob(firstJobId, { status: "SUCCEEDED", progress: 100 });
    const stalePack = repository.getPrintPackByJobId(firstJobId);
    expect(stalePack).toBeDefined();
    repository.updatePrintPack(stalePack!.id, { status: "SUCCEEDED", manifest: { mockupScene: "2000.01" } });

    const second = await app.inject({ method: "POST", url: `/api/v1/patterns/${pattern.id}/print-pack-jobs`, payload: { specId: "mug-11oz-wrap" } });
    expect(second.statusCode).toBe(202);
    expect(second.json<{ job: { id: string } }>().job.id).not.toBe(firstJobId);

    // 新建包渲染完成后（manifest 带当前场景版本），同指纹请求回到 200 复用
    const newJobId = second.json<{ job: { id: string } }>().job.id;
    repository.updateJob(newJobId, { status: "SUCCEEDED", progress: 100 });
    repository.updatePrintPack(repository.getPrintPackByJobId(newJobId)!.id, { status: "SUCCEEDED", manifest: { mockupScene: POD_MOCKUP_SCENE_VERSION } });
    const reuse = await app.inject({ method: "POST", url: `/api/v1/patterns/${pattern.id}/print-pack-jobs`, payload: { specId: "mug-11oz-wrap" } });
    expect(reuse.statusCode).toBe(200);
    expect(reuse.json<{ job: { id: string } }>().job.id).toBe(newJobId);
  });

  it("平铺排列仅满印生效：居中携带拒绝，满印进入任务快照，缺省直排", async () => {
    const pattern = seedPattern("repeat-pack");
    const centered = await app.inject({ method: "POST", url: `/api/v1/patterns/${pattern.id}/print-pack-jobs`, payload: { specId: "tshirt-front-12x16", layout: "CENTERED", repeatLayout: "MIRROR" } });
    expect(centered.statusCode).toBe(400);

    const tiled = await app.inject({ method: "POST", url: `/api/v1/patterns/${pattern.id}/print-pack-jobs`, payload: { specId: "tshirt-front-12x16", layout: "TILE", repeatLayout: "HALF_DROP" } });
    expect(tiled.statusCode).toBe(202);
    expect(repository.getJob(tiled.json<{ job: { id: string } }>().job.id)?.input).toMatchObject({ layout: "TILE", repeatLayout: "HALF_DROP" });

    const implicit = await app.inject({ method: "POST", url: `/api/v1/patterns/${pattern.id}/print-pack-jobs`, payload: { specId: "tshirt-front-12x16", layout: "TILE" } });
    expect(implicit.statusCode).toBe(202);
    expect(repository.getJob(implicit.json<{ job: { id: string } }>().job.id)?.input).toMatchObject({ repeatLayout: "STRAIGHT" });
  });

  it("FAILED 任务不放行复用，同指纹重提走新建", async () => {
    const pattern = seedPattern("failed-pack");
    const first = await app.inject({ method: "POST", url: `/api/v1/patterns/${pattern.id}/print-pack-jobs`, payload: { specId: "poster-18x24" } });
    const jobId = first.json<{ job: { id: string } }>().job.id;
    repository.updateJob(jobId, { status: "FAILED", progress: 100, error: { message: "boom" } });

    const second = await app.inject({ method: "POST", url: `/api/v1/patterns/${pattern.id}/print-pack-jobs`, payload: { specId: "poster-18x24" } });
    expect(second.statusCode).toBe(202);
    expect(second.json<{ job: { id: string } }>().job.id).not.toBe(jobId);
  });
});

describe("POST /api/v1/patterns/:patternId/tile-check-jobs 验缝", () => {
  it("无图稿的花型拒绝验缝，不产生任务", async () => {
    const pattern = seedPattern("no-artwork", null);
    const response = await app.inject({ method: "POST", url: `/api/v1/patterns/${pattern.id}/tile-check-jobs` });
    expect(response.statusCode).toBe(409);
    expect(response.json<{ error: { code: string } }>().error.code).toBe("CONFLICT");

    const unknown = await app.inject({ method: "POST", url: `/api/v1/patterns/${randomUUID()}/tile-check-jobs` });
    expect(unknown.statusCode).toBe(404);
  });

  it("同花型同算法版本复用任务，判定随花型下发且新花型默认 NONE", async () => {
    const pattern = seedPattern("tile-check", "patterns/tile.png");
    // 新入库花型不带上任何"已验过"的假定
    expect(pattern).toMatchObject({ tileable: "NONE", tileableScore: null, tileableCheckedWith: null });

    const first = await app.inject({ method: "POST", url: `/api/v1/patterns/${pattern.id}/tile-check-jobs` });
    expect(first.statusCode).toBe(202);
    expect(first.json<{ type: string }>().type).toBe("PATTERN_TILE_CHECK");
    const jobId = first.json<{ id: string }>().id;

    // 在途重复提交复用同一任务，不重复入队
    const second = await app.inject({ method: "POST", url: `/api/v1/patterns/${pattern.id}/tile-check-jobs` });
    expect(second.statusCode).toBe(202);
    expect(second.json<{ id: string }>().id).toBe(jobId);

    // 判定回写后：任务终态复用返回 200，判定与算法版本随花型列表下发
    repository.setPatternTileable(pattern.id, { status: "FAILED", score: 0.2, algorithmVersion: TILEABILITY_ALGORITHM_VERSION });
    repository.updateJob(jobId, { status: "SUCCEEDED", progress: 100 });
    const third = await app.inject({ method: "POST", url: `/api/v1/patterns/${pattern.id}/tile-check-jobs` });
    expect(third.statusCode).toBe(200);
    expect(third.json<{ id: string }>().id).toBe(jobId);

    const listed = await app.inject({ method: "GET", url: "/api/v1/patterns" });
    const item = listed.json<{ items: Array<{ id: string }> }>().items.find((entry) => entry.id === pattern.id);
    expect(item).toMatchObject({ tileable: "FAILED", tileableScore: 0.2, tileableCheckedWith: TILEABILITY_ALGORITHM_VERSION });
  });
});

describe("成包流水线（三问一跑）", () => {
  function pipelineAnswers() {
    const provider = saveProvider();
    return { listingProviderId: provider.id, listingModelId: "reasoner" };
  }

  it("建链按「验缝 → 规格包 → 文案」创建并起跑第一步；进行中的同参数流水线复用，终态后不再复用", async () => {
    const pattern = seedPattern("pipe-create");
    const answers = pipelineAnswers();

    const created = await app.inject({
      method: "POST",
      url: `/api/v1/patterns/${pattern.id}/pipelines`,
      payload: { specId: "tshirt-front-12x16", layout: "CENTERED", listingPlatform: "ETSY", ...answers },
    });
    expect(created.statusCode).toBe(202);
    const pipeline = created.json<{ id: string; status: string; steps: Array<{ id: string; step: string; status: string; jobId: string | null }> }>();
    // 从既有花型建链时第一问（图案从哪来）已被入口回答，步骤表里没有 SOURCE
    expect(pipeline.steps.map((entry) => entry.step)).toEqual(["TILE_CHECK", "PRINT_PACK", "LISTING"]);
    expect(pipeline.steps.map((entry) => entry.status)).toEqual(["QUEUED", "PENDING", "PENDING"]);
    expect(pipeline.status).toBe("RUNNING");

    const tileStep = pipeline.steps[0]!;
    expect(tileStep.jobId).toBeTruthy();
    expect(repository.getJob(tileStep.jobId!)).toMatchObject({ type: "PATTERN_TILE_CHECK", projectId: null });
    // 规格包与文案的任务此刻不该存在：它们由 worker 在一步成功后推进创建
    expect(repository.getPrintPackByJobId(pipeline.steps[1]!.jobId ?? "")).toBeUndefined();

    const reusable = await app.inject({
      method: "POST",
      url: `/api/v1/patterns/${pattern.id}/pipelines`,
      payload: { specId: "tshirt-front-12x16", layout: "CENTERED", listingPlatform: "ETSY", ...answers },
    });
    expect(reusable.statusCode).toBe(200);
    expect(reusable.json<{ id: string }>().id).toBe(pipeline.id);

    // 用户重跑是有意义的意图：已完成的流水线不再被静默复用
    repository.updatePatternPipeline(pipeline.id, { status: "SUCCEEDED" });
    const rerun = await app.inject({
      method: "POST",
      url: `/api/v1/patterns/${pattern.id}/pipelines`,
      payload: { specId: "tshirt-front-12x16", layout: "CENTERED", listingPlatform: "ETSY", ...answers },
    });
    expect(rerun.statusCode).toBe(202);
    expect(rerun.json<{ id: string }>().id).not.toBe(pipeline.id);
  });

  it("无图稿花型、未知规格、非视觉文案模型都被挡在建链之前", async () => {
    const provider = saveProvider();
    const blank = seedPattern("pipe-blank", null);
    const specAnswers = { listingProviderId: provider.id, listingModelId: "reasoner" };

    const noArtwork = await app.inject({ method: "POST", url: `/api/v1/patterns/${blank.id}/pipelines`, payload: { specId: "tshirt-front-12x16", listingPlatform: "ETSY", ...specAnswers } });
    expect(noArtwork.statusCode).toBe(409);

    const pattern = seedPattern("pipe-guards");
    const badSpec = await app.inject({ method: "POST", url: `/api/v1/patterns/${pattern.id}/pipelines`, payload: { specId: "not-a-spec", listingPlatform: "ETSY", ...specAnswers } });
    expect(badSpec.statusCode).toBe(400);

    // 文案步骤要读花型图，纯生图模型（supportsVision=false）不能接文案
    const blind = await app.inject({ method: "POST", url: `/api/v1/patterns/${pattern.id}/pipelines`, payload: { specId: "tshirt-front-12x16", listingPlatform: "ETSY", listingProviderId: provider.id, listingModelId: "image" } });
    expect(blind.statusCode).toBe(422);
    expect(blind.json<{ error: { code: string } }>().error.code).toBe("CAPABILITY_UNSUPPORTED");
  });

  it("满印验缝未通过时停在 AWAITING_INPUT，两个出口都明确可选", async () => {
    const pattern = seedPattern("pipe-seam");
    const answers = pipelineAnswers();
    const created = await app.inject({
      method: "POST",
      url: `/api/v1/patterns/${pattern.id}/pipelines`,
      payload: { specId: "tshirt-front-12x16", layout: "TILE", listingPlatform: "ETSY", ...answers },
    });
    const pipeline = created.json<{ id: string; steps: Array<{ id: string; step: string }> }>();

    // 模拟 worker 判定：验缝未通过，流水线停在 AWAITING_INPUT，规格包不被起跑
    const tileStep = repository.getPatternPipeline(pipeline.id)!.steps.find((entry) => entry.step === "TILE_CHECK")!;
    repository.updatePatternPipelineStep(tileStep.id, { status: "SUCCEEDED", detail: { tileable: "FAILED", warning: "验缝未通过" } });
    repository.updatePatternPipeline(pipeline.id, { status: "AWAITING_INPUT", blockReason: "SEAM_RISK" });

    const receipt = await app.inject({ method: "GET", url: `/api/v1/pattern-pipelines/${pipeline.id}` });
    expect(receipt.statusCode).toBe(200);
    expect(receipt.json<{ status: string; blockReason: string }>()).toMatchObject({ status: "AWAITING_INPUT", blockReason: "SEAM_RISK" });

    // 裁决点只认 /continue：单步重跑不能成为绕过接缝风险直接出满印的暗门
    const bypass = await app.inject({ method: "POST", url: `/api/v1/pattern-pipelines/${pipeline.id}/steps/PRINT_PACK/retry` });
    expect(bypass.statusCode).toBe(409);
    expect(bypass.json<{ error: { message: string } }>().error.message).toContain("裁决");
    expect(repository.getPatternPipeline(pipeline.id)!.steps.find((entry) => entry.step === "PRINT_PACK")).toMatchObject({ status: "PENDING", jobId: null });

    // 出口一：改为居中继续。版式必须在建任务之前落库，否则规格包会按旧的满印版式出图
    const centered = await app.inject({ method: "POST", url: `/api/v1/pattern-pipelines/${pipeline.id}/continue`, payload: { resolution: "USE_CENTERED" } });
    expect(centered.statusCode).toBe(202);
    expect(centered.json<{ status: string; layout: string }>()).toMatchObject({ status: "RUNNING", layout: "CENTERED" });
    const packStep = repository.getPatternPipeline(pipeline.id)!.steps.find((entry) => entry.step === "PRINT_PACK")!;
    expect(packStep).toMatchObject({ status: "QUEUED" });
    expect(repository.getJob(packStep.jobId!)?.input).toMatchObject({ layout: "CENTERED" });

    // 裁决只在 AWAITING_INPUT 时有意义，重复裁决要挡住
    const again = await app.inject({ method: "POST", url: `/api/v1/pattern-pipelines/${pipeline.id}/continue`, payload: { resolution: "ALLOW_SEAM" } });
    expect(again.statusCode).toBe(409);
  });

  it("平铺排列随答案落库并随收据下发；居中携带排列在建链前拒绝", async () => {
    const pattern = seedPattern("pipe-repeat");
    const answers = pipelineAnswers();

    const rejected = await app.inject({
      method: "POST",
      url: `/api/v1/patterns/${pattern.id}/pipelines`,
      payload: { specId: "tshirt-front-12x16", layout: "CENTERED", repeatLayout: "MIRROR", listingPlatform: "ETSY", ...answers },
    });
    expect(rejected.statusCode).toBe(400);

    const created = await app.inject({
      method: "POST",
      url: `/api/v1/patterns/${pattern.id}/pipelines`,
      payload: { specId: "tshirt-front-12x16", layout: "TILE", repeatLayout: "HALF_DROP", listingPlatform: "ETSY", ...answers },
    });
    expect(created.statusCode).toBe(202);
    expect(created.json<{ repeatLayout: string }>().repeatLayout).toBe("HALF_DROP");
    // 缺省直排：旧客户端不带该字段也能建链
    const implicit = await app.inject({
      method: "POST",
      url: `/api/v1/patterns/${pattern.id}/pipelines`,
      payload: { specId: "tshirt-front-12x16", layout: "TILE", listingPlatform: "ETSY", ...answers },
    });
    expect(implicit.json<{ repeatLayout: string }>().repeatLayout).toBe("STRAIGHT");
  });

  it("换镜像出口：版式保持满印、排列改写为 MIRROR 并带进规格包任务", async () => {
    const pattern = seedPattern("pipe-mirror");
    const answers = pipelineAnswers();
    const created = await app.inject({
      method: "POST",
      url: `/api/v1/patterns/${pattern.id}/pipelines`,
      payload: { specId: "tshirt-front-12x16", layout: "TILE", listingPlatform: "ETSY", ...answers },
    });
    const pipeline = created.json<{ id: string; steps: Array<{ step: string }> }>();
    const tileStep = repository.getPatternPipeline(pipeline.id)!.steps.find((entry) => entry.step === "TILE_CHECK")!;
    repository.updatePatternPipelineStep(tileStep.id, { status: "SUCCEEDED", detail: { tileable: "FAILED" } });
    repository.updatePatternPipeline(pipeline.id, { status: "AWAITING_INPUT", blockReason: "SEAM_RISK" });

    const mirrored = await app.inject({ method: "POST", url: `/api/v1/pattern-pipelines/${pipeline.id}/continue`, payload: { resolution: "USE_MIRROR" } });
    expect(mirrored.statusCode).toBe(202);
    expect(mirrored.json<{ layout: string; repeatLayout: string; status: string }>()).toMatchObject({ layout: "TILE", repeatLayout: "MIRROR", status: "RUNNING" });
    const packStep = repository.getPatternPipeline(pipeline.id)!.steps.find((entry) => entry.step === "PRINT_PACK")!;
    expect(packStep).toMatchObject({ status: "QUEUED" });
    expect(repository.getJob(packStep.jobId!)?.input).toMatchObject({ layout: "TILE", repeatLayout: "MIRROR" });
  });

  it("仍出满印出口保留 TILE 版式；单步重跑重置下游并拒绝在途步骤与 SOURCE 步骤", async () => {
    const pattern = seedPattern("pipe-retry");
    const answers = pipelineAnswers();
    const created = await app.inject({
      method: "POST",
      url: `/api/v1/patterns/${pattern.id}/pipelines`,
      payload: { specId: "tshirt-front-12x16", layout: "TILE", listingPlatform: "ETSY", ...answers },
    });
    const pipeline = created.json<{ id: string; steps: Array<{ id: string; step: string; status: string }> }>();
    const tileStep = repository.getPatternPipeline(pipeline.id)!.steps.find((entry) => entry.step === "TILE_CHECK")!;
    repository.updatePatternPipelineStep(tileStep.id, { status: "SUCCEEDED" });
    repository.updatePatternPipeline(pipeline.id, { status: "AWAITING_INPUT", blockReason: "SEAM_RISK" });

    const allowSeam = await app.inject({ method: "POST", url: `/api/v1/pattern-pipelines/${pipeline.id}/continue`, payload: { resolution: "ALLOW_SEAM" } });
    expect(allowSeam.statusCode).toBe(202);
    expect(allowSeam.json<{ layout: string }>().layout).toBe("TILE");

    const packStep = repository.getPatternPipeline(pipeline.id)!.steps.find((entry) => entry.step === "PRINT_PACK")!;
    // 在途步骤不能重跑：会与正在执行的 worker 争抢同一份领域记录
    const inFlight = await app.inject({ method: "POST", url: `/api/v1/pattern-pipelines/${pipeline.id}/steps/PRINT_PACK/retry` });
    expect(inFlight.statusCode).toBe(409);

    // 重跑验缝：该步与其下游一起回到 PENDING，再按 position 重新起跑验缝本身
    const retried = await app.inject({ method: "POST", url: `/api/v1/pattern-pipelines/${pipeline.id}/steps/TILE_CHECK/retry` });
    expect(retried.statusCode).toBe(202);
    const steps = repository.getPatternPipeline(pipeline.id)!.steps;
    expect(steps.find((entry) => entry.step === "TILE_CHECK")).toMatchObject({ status: "QUEUED" });
    expect(steps.find((entry) => entry.step === "PRINT_PACK")).toMatchObject({ status: "PENDING", jobId: null });
    expect(steps.find((entry) => entry.step === "LISTING")).toMatchObject({ status: "PENDING" });

    const unknownStep = await app.inject({ method: "POST", url: `/api/v1/pattern-pipelines/${pipeline.id}/steps/NOPE/retry` });
    expect(unknownStep.statusCode).toBe(400);
  });

  it("取消流水线先终止在途任务，再把余下步骤与流水线一起置为取消", async () => {
    const pattern = seedPattern("pipe-cancel");
    const answers = pipelineAnswers();
    const created = await app.inject({
      method: "POST",
      url: `/api/v1/patterns/${pattern.id}/pipelines`,
      payload: { specId: "tshirt-front-12x16", layout: "CENTERED", listingPlatform: "ETSY", ...answers },
    });
    const pipeline = created.json<{ id: string; steps: Array<{ id: string; jobId: string | null }> }>();
    const tileJobId = pipeline.steps[0]!.jobId!;

    const cancelled = await app.inject({ method: "POST", url: `/api/v1/pattern-pipelines/${pipeline.id}/cancel` });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json<{ status: string }>().status).toBe("CANCELLED");
    expect(repository.getJob(tileJobId)?.cancelRequested).toBe(true);
    const steps = repository.getPatternPipeline(pipeline.id)!.steps;
    expect(steps.map((entry) => entry.status)).toEqual(["CANCELLED", "CANCELLED", "CANCELLED"]);

    // 终态流水线再取消是幂等的，不报错也不产生新状态
    const idempotent = await app.inject({ method: "POST", url: `/api/v1/pattern-pipelines/${pipeline.id}/cancel` });
    expect(idempotent.statusCode).toBe(200);
    expect(idempotent.json<{ status: string }>().status).toBe("CANCELLED");
  });
});

/** 极简 multipart 编码器：现有用例都绕开多段表单，而两个源入口的流水线答案只能走 multipart。 */
function multipartBody(boundary: string, file: { field: string; filename: string; mimeType: string; content: Buffer }, fields: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\nContent-Type: ${file.mimeType}\r\n\r\n`));
  parts.push(file.content);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return Buffer.concat(parts);
}

describe("源入口接「接着成包」", () => {
  async function pngBuffer(): Promise<Buffer> {
    return sharp({ create: { width: 12, height: 12, channels: 4, background: { r: 20, g: 40, b: 60, alpha: 1 } } }).png().toBuffer();
  }

  function segmentationProvider() {
    return saveProvider([
      ...DEFAULT_MODELS,
      { id: "sam", supportsVision: false, supportsThinking: false, supportsTools: false, supportsStructuredOutput: false, imageApiKind: null, segmentationProtocol: "gitee_sam3" },
    ]);
  }

  it("提取带上成包答案：同一次请求建源任务 + 指向它的 SOURCE 步骤，且不在 API 侧起跑后续步骤", async () => {
    const provider = segmentationProvider();
    const boundary = "----ecomgen-test-boundary";
    const answers = { specId: "tshirt-front-12x16", layout: "CENTERED", listingPlatform: "ETSY", listingProviderId: provider.id, listingModelId: "reasoner" };
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/patterns/extract-jobs",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipartBody(boundary, { field: "file", filename: "source.png", mimeType: "image/png", content: await pngBuffer() }, {
        providerId: provider.id,
        modelId: "sam",
        pipeline: JSON.stringify(answers),
      }),
    });
    expect(response.statusCode).toBe(202);
    const jobId = response.json<{ id: string }>().id;

    const created = repository.listPatternsByJobId(jobId);
    expect(created).toHaveLength(1);
    const pipelines = repository.listPatternPipelines(created[0]!.id);
    expect(pipelines).toHaveLength(1);
    const pipeline = pipelines[0]!;
    // 步骤表里有 SOURCE（这次的图案来源就是这次提取），并已绑上来源任务
    expect(pipeline.steps.map((entry) => entry.step)).toEqual(["SOURCE", "TILE_CHECK", "PRINT_PACK", "LISTING"]);
    expect(pipeline.steps[0]).toMatchObject({ status: "QUEUED", jobId });
    expect(pipeline).toMatchObject({ status: "RUNNING", patternId: created[0]!.id, specId: "tshirt-front-12x16" });
    // 后续步骤必须等 SOURCE 产出：API 不越权先建任务
    expect(pipeline.steps.slice(1).every((entry) => entry.status === "PENDING" && entry.jobId === null)).toBe(true);
  });

  it("生成式提取走生图模型：底版能力提交前校验，mode 与底版进任务快照", async () => {
    // DEFAULT_MODELS 的 image 模型不支持透明底（supportsTransparentBackground 按 id 家族判定）
    const provider = saveProvider();
    const boundary = "----ecomgen-test-boundary";
    const files = { field: "file", filename: "source.png", mimeType: "image/png", content: await pngBuffer() };

    // 要透明底而模型给不了：提交即拒，且发生在落源图之前，不留半个花型
    const transparent = await app.inject({
      method: "POST",
      url: "/api/v1/patterns/extract-jobs",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipartBody(boundary, files, { mode: "GENERATE", providerId: provider.id, modelId: "image" }),
    });
    expect(transparent.statusCode).toBe(422);

    const white = await app.inject({
      method: "POST",
      url: "/api/v1/patterns/extract-jobs",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipartBody(boundary, files, { mode: "GENERATE", providerId: provider.id, modelId: "image", background: "WHITE" }),
    });
    expect(white.statusCode).toBe(202);
    const job = repository.getJob(white.json<{ id: string }>().id)!;
    expect(job.input).toMatchObject({ mode: "GENERATE", background: "WHITE", imageProviderId: provider.id, imageModelId: "image", segmentationProviderId: null });
  });

  it("上传带上成包答案：图案已在库里，直接按既有花型起跑验缝", async () => {
    const provider = segmentationProvider();
    const boundary = "----ecomgen-test-boundary";
    const answers = { specId: "mug-11oz-wrap", listingPlatform: "AMAZON", listingProviderId: provider.id, listingModelId: "reasoner" };
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/patterns/upload",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipartBody(boundary, { field: "file", filename: "tile.png", mimeType: "image/png", content: await pngBuffer() }, { pipeline: JSON.stringify(answers) }),
    });
    expect(response.statusCode).toBe(201);
    const patternId = response.json<{ id: string }>().id;

    const pipelines = repository.listPatternPipelines(patternId);
    expect(pipelines).toHaveLength(1);
    const pipeline = pipelines[0]!;
    // 上传没有来源任务可等，所以没有 SOURCE 步骤，第一步已起跑
    expect(pipeline.steps.map((entry) => entry.step)).toEqual(["TILE_CHECK", "PRINT_PACK", "LISTING"]);
    expect(pipeline.steps[0]).toMatchObject({ status: "QUEUED" });
    expect(repository.getJob(pipeline.steps[0]!.jobId!)).toMatchObject({ type: "PATTERN_TILE_CHECK" });
    // 未显式给版式时落到缺省居中
    expect(pipeline).toMatchObject({ status: "RUNNING", layout: "CENTERED" });
  });

  it("成包答案本身出错时整条请求被拒，不留半个花型", async () => {
    const provider = segmentationProvider();
    const boundary = "----ecomgen-test-boundary";
    const files = { field: "file", filename: "tile.png", mimeType: "image/png", content: await pngBuffer() };

    // 未知规格：答案在入队前就被校验，花型不该入库
    const badSpec = await app.inject({
      method: "POST",
      url: "/api/v1/patterns/upload",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipartBody(boundary, files, { pipeline: JSON.stringify({ specId: "not-a-spec", listingPlatform: "ETSY", listingProviderId: provider.id, listingModelId: "reasoner" }) }),
    });
    expect(badSpec.statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/v1/patterns" })).json<{ items: unknown[] }>().items).toHaveLength(0);

    // 不是合法 JSON：与"没填"给不同口径的报错
    const notJson = await app.inject({
      method: "POST",
      url: "/api/v1/patterns/upload",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipartBody(boundary, files, { pipeline: "{oops" }),
    });
    expect(notJson.statusCode).toBe(400);
    expect(notJson.json<{ error: { message: string } }>().error.message).toContain("JSON");
  });
});
