import { geminiImageResolutionTiers } from "@ecomgen/contracts";
import { requestSignal } from "./abort.js";
import type { ImageEditInput, ImageGenerationInput, ImageGenerationResult, ImageInput, ProviderConnection, ProviderProbeResult } from "./openai-compatible.js";
import { MODEL_LIST_TIMEOUT_MS, ProviderError } from "./openai-compatible.js";

// NB3 重负载（8K/多层/高分辨率）官方建议客户端超时 ≥300s；中转非流式投递还含长队列，
// 实测 8K 服务端 ~350-490s 才完成，故对齐 seedream-layerize 取 600s，避免本可完成的生成被杀掉。
const GEMINI_REQUEST_TIMEOUT_MS = 600_000;

/** Google Gemini native image generation（Nano Banana）适配器。 */
export class GeminiImageProvider {
  public constructor(private readonly connection: ProviderConnection) {}

  public async generate(input: ImageGenerationInput): Promise<ImageGenerationResult> {
    return this.request(input.model, input.prompt, input.images, input.idempotencyKey, input.imageAspectRatio, input.imageResolution, input.background, input.signal);
  }

  public async editImage(input: ImageEditInput): Promise<ImageGenerationResult> {
    return this.request(input.model, input.prompt, [input.sourceImage, ...(input.referenceImages ?? [])], input.idempotencyKey, input.imageAspectRatio, input.imageResolution, input.background, input.signal);
  }

  public async probe(): Promise<ProviderProbeResult> {
    const started = Date.now();
    const response = await fetch(new URL("models", this.baseUrl()), { headers: this.headers(), signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS) });
    if (!response.ok) throw new ProviderError(`Gemini models endpoint returned HTTP ${response.status}`, response.status);
    const body = await response.json() as { models?: Array<{ name?: string }> };
    const models = Array.isArray(body.models)
      ? body.models.flatMap((entry) => typeof entry.name === "string" ? [entry.name.replace(/^models\//, "")] : [])
      : null;
    return { latencyMs: Date.now() - started, models };
  }

  private async request(model: string, prompt: string, images?: ImageInput[], idempotencyKey?: string, imageAspectRatio?: string, imageResolution?: string, background?: "transparent" | "opaque" | "auto", cancel?: AbortSignal): Promise<ImageGenerationResult> {
    const parts = [
      { text: prompt },
      ...(images ?? []).map((image) => ({ inlineData: { mimeType: image.mimeType, data: image.data.toString("base64") } }))
    ];
    // imageSize 只有支持分辨率档位的 Gemini 模型才下发；档位判定与 web 选择器同源（contracts）。
    const sendResolution = Boolean(imageResolution) && geminiImageResolutionTiers(model).length > 1;
    const imageConfig = {
      ...(imageAspectRatio && imageAspectRatio !== "AUTO" ? { aspectRatio: imageAspectRatio } : {}),
      ...(sendResolution ? { imageSize: imageResolution } : {}),
      // 透明底由 background 表达；NB3 transparent 自动出 RGBA PNG，不发 imageOutputOptions/mimeType
      //（generativelanguage v1beta 的 ImageConfig 无该字段，发了会 400）。
      ...(background ? { background } : {})
    };
    const response = await fetch(new URL(`models/${encodeURIComponent(model)}:generateContent`, this.baseUrl()), {
      method: "POST",
      headers: this.headers({
        "content-type": "application/json",
        ...(idempotencyKey ? { "x-goog-request-id": idempotencyKey } : {})
      }),
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseModalities: ["IMAGE"],
          ...(Object.keys(imageConfig).length ? { imageConfig } : {})
        }
      }),
      signal: requestSignal(cancel, GEMINI_REQUEST_TIMEOUT_MS)
    });
    if (!response.ok) throw new ProviderError(await response.text(), response.status);
    const image = geminiImagesFromBody(await response.json())[0];
    if (!image) throw new ProviderError("Gemini response does not contain an image", 502);
    return { image: image.data, mimeType: image.mimeType };
  }

  private baseUrl(): string {
    return this.connection.baseUrl.endsWith("/") ? this.connection.baseUrl : `${this.connection.baseUrl}/`;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { "x-goog-api-key": this.connection.apiKey, ...extra };
  }
}

export interface GeminiImage {
  mimeType: string;
  data: Buffer;
}

interface GeminiInlineData { mimeType?: string; data?: string }
interface GeminiPart {
  thought?: boolean;
  inlineData?: GeminiInlineData;
  inline_data?: { mime_type?: string; data?: string };
}

/**
 * 从 generateContent 响应按 z-order 收集所有真实图片 part。
 *
 * NB3 的图不一定是 parts[0]：响应可能先含 `thought:true` 的思考图（不计费）与
 * `toolCall`/`toolResponse`（MEDIA_PROCESSING，无 inlineData）等 part。必须跳过思考图与
 * 一切无 inlineData 的 part，否则单图链路会取到思考图、分层链路会漏层或错位。
 * 兼容 camelCase `inlineData` 与 snake_case `inline_data` 两种命名。
 */
export function geminiImagesFromBody(body: unknown): GeminiImage[] {
  const candidates = (body as { candidates?: Array<{ content?: { parts?: GeminiPart[] } }> })?.candidates;
  if (!Array.isArray(candidates)) return [];
  const images: GeminiImage[] = [];
  for (const part of candidates.flatMap((candidate) => candidate.content?.parts ?? [])) {
    if (part.thought) continue;
    const inline = part.inlineData?.data
      ? { mimeType: part.inlineData.mimeType, data: part.inlineData.data }
      : part.inline_data?.data
        ? { mimeType: part.inline_data.mime_type, data: part.inline_data.data }
        : null;
    if (!inline?.data) continue;
    images.push({ mimeType: inline.mimeType ?? "image/png", data: Buffer.from(inline.data, "base64") });
  }
  return images;
}
