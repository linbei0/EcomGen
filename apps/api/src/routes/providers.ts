import type { FastifyInstance } from "fastify";
import {
  GeminiImageProvider,
  GeminiLayerizeProvider,
  OpenAiCompatibleImageProvider,
  ProviderError,
  SeedreamLayerizeProvider,
  createSegmentationProvider,
  discoverProviderModels,
  probeReasoning,
  type PromptSegmentationProtocol,
} from "@ecomgen/providers";
import type { ProviderRecord } from "@ecomgen/core";
import { CreateProviderInput, DiscoverProviderModelsInput, sameProviderBaseUrl, TestProviderInput, UpdateProviderInput } from "@ecomgen/contracts";
import type { ReasoningProtocolProfile } from "@ecomgen/contracts";
import type { ApiContext } from "../context.js";
import { ApiError } from "../errors.js";
import { missing } from "../helpers.js";
import { parseBody } from "../http-input.js";
import { enumValue, normalizeModels, parameter, readOptionalText, readText } from "../input-normalizers.js";

function publicProvider(value: ProviderRecord): object { const { encryptedApiKey, ...provider } = value; return { ...provider, hasApiKey: Boolean(encryptedApiKey) }; }

// 同一网关的不同路径也可能属于不同服务，复用密钥前必须核对完整地址。
function resolveProviderConnection(provider: ProviderRecord, input: { baseUrl?: string; apiKey?: string }) {
  const baseUrl = readOptionalText(input.baseUrl) ?? provider.baseUrl;
  const apiKey = readOptionalText(input.apiKey);
  if (apiKey) return { baseUrl, apiKey };
  if (!sameProviderBaseUrl(baseUrl, provider.baseUrl)) {
    throw new ApiError(400, "VALIDATION_ERROR", "服务地址已变更，请重新输入 API Key");
  }
  return { baseUrl: provider.baseUrl, apiKey };
}

export function registerProviderRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const { repository, secrets, events } = ctx;
  app.get("/api/v1/providers", async () => ({ items: repository.listProviders().map(publicProvider), nextCursor: null }));
  app.post("/api/v1/providers", async (request, reply) => {
    const body = parseBody(CreateProviderInput, request.body);
    const models = normalizeModels(body.models);
    const apiKey = readText(body.apiKey, "apiKey");
    const reasoningProtocol = enumValue<ReasoningProtocolProfile>(body.reasoningProtocol ?? "openai", ["openai", "dashscope_qwen", "openai_responses"], "reasoningProtocol");
    const record = repository.saveProvider({ name: readText(body.name, "name"), baseUrl: readText(body.baseUrl, "baseUrl"), reasoningProtocol, encryptedApiKey: secrets.encrypt(apiKey), models });
    await events.publish("system", "provider.updated", publicProvider(record)); return reply.code(201).send(publicProvider(record));
  });
  app.patch("/api/v1/providers/:providerId", async (request) => {
    const id = parameter(request, "providerId"); const current = repository.getProvider(id); if (!current) missing("provider", id);
    const body = parseBody(UpdateProviderInput, request.body);
    const reasoningProtocol = body.reasoningProtocol === undefined ? current.reasoningProtocol : enumValue<ReasoningProtocolProfile>(body.reasoningProtocol, ["openai", "dashscope_qwen", "openai_responses"], "reasoningProtocol");
    const { baseUrl, apiKey } = resolveProviderConnection(current, body);
    const record = repository.saveProvider({ id, name: readOptionalText(body.name) ?? current.name, baseUrl, reasoningProtocol, encryptedApiKey: apiKey ? secrets.encrypt(apiKey) : current.encryptedApiKey, models: body.models ? normalizeModels(body.models) : current.models });
    await events.publish("system", "provider.updated", publicProvider(record)); return publicProvider(record);
  });
  app.post("/api/v1/providers/discover-models", async (request) => {
    const body = parseBody(DiscoverProviderModelsInput, request.body);
    let baseUrl: string | undefined;
    let apiKey: string | undefined;
    if (body.providerId !== undefined) {
      const providerId = readText(body.providerId, "providerId");
      const provider = repository.getProvider(providerId);
      if (!provider) missing("provider", providerId);
      const connection = resolveProviderConnection(provider, body);
      baseUrl = connection.baseUrl;
      apiKey = connection.apiKey ?? secrets.decrypt(provider.encryptedApiKey);
    } else {
      baseUrl = readOptionalText(body.baseUrl);
      apiKey = readOptionalText(body.apiKey);
    }
    if (!baseUrl) throw new ApiError(400, "VALIDATION_ERROR", "baseUrl is required when providerId is absent");
    if (!apiKey) throw new ApiError(400, "VALIDATION_ERROR", "apiKey is required when providerId is absent");
    // 零费用 GET /models，与 test 路由一样在 API 内同步完成，不经过队列
    try {
      return await discoverProviderModels({ baseUrl, apiKey });
    } catch (error) { if (error instanceof ProviderError) throw new ApiError(502, "PROVIDER_ERROR", error.message); throw error; }
  });
  app.post("/api/v1/providers/:providerId/test", async (request) => {
    const providerId = parameter(request, "providerId"); const provider = repository.getProvider(providerId); if (!provider) missing("provider", providerId);
    const body = parseBody(TestProviderInput, request.body); const modelId = readText(body.modelId, "modelId"); const kind = enumValue<"reasoning" | "image" | "segmentation">(body.kind ?? "image", ["reasoning", "image", "segmentation"], "kind");
    const model = provider.models.find((candidate) => candidate.id === modelId); if (!model) throw new ApiError(400, "VALIDATION_ERROR", "modelId is not declared by the selected provider");
    if (kind === "image" && !model.imageApiKind) throw new ApiError(422, "CAPABILITY_UNSUPPORTED", "Selected image model has no image API configured");
    if (kind === "segmentation" && !model.segmentationProtocol) throw new ApiError(422, "CAPABILITY_UNSUPPORTED", "Selected segmentation model has no segmentation API configured");
    try {
      if (kind === "reasoning") {
        const probeModel = model;
        const probe = await probeReasoning({ providerId, modelId, baseUrl: provider.baseUrl, protocol: provider.reasoningProtocol, supportsVision: probeModel.supportsVision, supportsThinking: probeModel.supportsThinking, supportsStructuredOutput: probeModel.supportsStructuredOutput, apiKey: secrets.decrypt(provider.encryptedApiKey) });
        return { ok: true, providerId, modelId, kind, latencyMs: probe.latencyMs, models: null, modelAvailable: true };
      }
      if (kind === "segmentation") {
        // 分割探测只做零费用连通性检查（/models 或最小请求），不调用真实分割
        const apiKey = secrets.decrypt(provider.encryptedApiKey);
        // seedream / gemini 走整图图层合成协议（无逐元素接口），其余文本提示协议统一由工厂选择适配器
        const probe = model.segmentationProtocol === "seedream_layerize"
          ? await new SeedreamLayerizeProvider({ baseUrl: provider.baseUrl, apiKey }).probe()
          : model.segmentationProtocol === "gemini_layerize"
            ? await new GeminiLayerizeProvider({ baseUrl: provider.baseUrl, apiKey }).probe()
            : await createSegmentationProvider(model.segmentationProtocol as PromptSegmentationProtocol, { baseUrl: provider.baseUrl, apiKey }).probe();
        return { ok: true, providerId, modelId, kind, ...probe, modelAvailable: null };
      }
      const probe = model.imageApiKind === "gemini"
        ? await new GeminiImageProvider({ baseUrl: provider.baseUrl, apiKey: secrets.decrypt(provider.encryptedApiKey) }).probe()
        : await new OpenAiCompatibleImageProvider({ baseUrl: provider.baseUrl, apiKey: secrets.decrypt(provider.encryptedApiKey) }).probe();
      return { ok: true, providerId, modelId, kind, ...probe, modelAvailable: probe.models === null ? null : probe.models.includes(modelId) };
    }
    catch (error) { if (error instanceof ProviderError) throw new ApiError(502, "PROVIDER_ERROR", error.message); throw error; }
  });
  app.delete("/api/v1/providers/:providerId", async (request, reply) => { const id = parameter(request, "providerId"); const result = repository.deleteProvider(id); if (result === "missing") missing("provider", id); return reply.code(204).send(); });
}
