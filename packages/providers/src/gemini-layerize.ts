import { requestSignal } from "./abort.js";
import { geminiImagesFromBody } from "./gemini.js";
import { MODEL_LIST_TIMEOUT_MS, ProviderConnection, ProviderError } from "./openai-compatible.js";

/**
 * Google Gemini Nano Banana 3 图层分解适配器（协议于 2026-12 对照官方 generateContent 契约校对）：
 * - 请求：同步 POST {baseUrl}/models/{model}:generateContent，x-goog-api-key 认证；baseUrl 形如
 *   https://generativelanguage.googleapis.com/v1beta（新参数只在 v1beta），路径按相对拼接。
 * - 图层分解是纯 prompt 驱动（无专门 task 字段）：parts 先内联源图再跟编号式分解 prompt，
 *   一次返回 3-6 张全画幅图——第 0 张是移除前景并补绘的底图，第 1..N 张是各前景元素的透明 RGBA 图层，
 *   按 z-order 排列且保持原始画布坐标。responseModalities 必须含 TEXT（分解走多模态推理）。
 * - thinkingConfig.thinkingLevel=high：密集布局/感知任务官方建议 high 以提升图层对齐。
 * - imageConfig.background 必须省略（auto）：transparent 会把补绘底图也变透明，破坏背景层。
 *   imageSize 默认 2K（官方建议 2K+high 提升对齐）；aspectRatio 由调用方按源图比例传入以锁定画布。
 *   不发 imageOutputOptions/mimeType（generativelanguage v1beta 的 ImageConfig 无该字段，发了会 400）。
 * - 响应图不一定是 parts[0]：可能先含 thought:true 思考图与 toolCall/toolResponse（无 inlineData），
 *   由 geminiImagesFromBody 统一跳过并按 z-order 收集全部真实图。
 * - 图层像素是模型重绘的：调用方必须只把 alpha 通道作为选区回贴原图，RGB 一律取自原图（PIXEL_PROTECTED）。
 * - 同步请求即计费（每层单独计价）：不做自动重试，避免网络抖动导致同一任务重复计费。
 * - 探测只发零费用 GET /models，不创建生成、不产生费用。
 */
export const DEFAULT_GEMINI_LAYERIZE_MODEL = "gemini-nano-banana-3";

// 多层 inline 输出显著慢于单图，官方建议重负载客户端超时 ≥300s；中转非流式投递还含长队列，
// 与 seedream-layerize 及 gemini 生图适配器对齐取 600s，避免本可完成的分解被杀掉。
const SUBMIT_TIMEOUT_MS = 600_000;

export interface GeminiLayerizeInput {
  /** 源图的 base64 data URI（本地产物内联）；恰好 1 张。 */
  imageUrl: string;
  /** 编号式分解 prompt（调用方按元素顺序构造，保证返回图层与元素一一对齐）。 */
  prompt: string;
  /** 匹配源图的宽高比（锁定输出画布比例）；省略时由模型从输入推断。 */
  aspectRatio?: string;
  /** 输出档位，默认 2K（官方建议 2K+high 提升图层对齐）。 */
  imageSize?: "1K" | "2K" | "4K" | "8K";
  /** 调用方取消信号；中断会真正断开在途请求，避免取消后继续等待并按次计费。 */
  signal?: AbortSignal;
}

export interface GeminiLayerizeResult {
  /** 第 0 张补绘底图；缺失时为 null。 */
  base: Buffer | null;
  /** 第 1..N 张前景图层，按 z-order；API 不带 name/bbox，调用方按编号 prompt 顺序对齐元素。 */
  layers: Buffer[];
}

export class GeminiLayerizeProvider {
  public constructor(private readonly connection: ProviderConnection, private readonly options: { modelId?: string } = { }) { }

  public async layerize(input: GeminiLayerizeInput): Promise<GeminiLayerizeResult> {
    const modelId = this.options.modelId ?? DEFAULT_GEMINI_LAYERIZE_MODEL;
    const source = readInputImage(input.imageUrl);
    const imageConfig = {
      ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
      imageSize: input.imageSize ?? "2K"
    };
    const response = await fetch(new URL(`models/${encodeURIComponent(modelId)}:generateContent`, this.baseUrl()), {
      method: "POST",
      headers: { "x-goog-api-key": this.connection.apiKey, "content-type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [
          { inlineData: { mimeType: source.mimeType, data: source.data.toString("base64") } },
          { text: input.prompt }
        ] }],
        generationConfig: {
          responseModalities: ["TEXT", "IMAGE"],
          thinkingConfig: { thinkingLevel: "high" },
          // background 省略（auto）：transparent 会让补绘底图也透明，破坏背景层。
          imageConfig
        }
      }),
      signal: requestSignal(input.signal, SUBMIT_TIMEOUT_MS)
    });
    if (!response.ok) throw new ProviderError(await errorText(response), response.status);
    const body = await response.json() as { error?: { message?: unknown } };
    if (typeof body.error?.message === "string" && body.error.message.length > 0) throw new ProviderError(body.error.message, 502);
    const images = geminiImagesFromBody(body);
    if (images.length === 0) throw new ProviderError("Gemini layerize response returned no layers", 502);
    const [base, ...rest] = images;
    return { base: base?.data ?? null, layers: rest.map((image) => image.data) };
  }

  /** 探测只发零费用 GET /models（不创建生成、不计费）；非 2xx 如实报错，不伪装成“连通成功”。 */
  public async probe(): Promise<{ latencyMs: number; models: null }> {
    const started = Date.now();
    const response = await fetch(new URL("models", this.baseUrl()), {
      headers: { "x-goog-api-key": this.connection.apiKey },
      signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS)
    });
    if (!response.ok) throw new ProviderError(`Gemini models endpoint returned HTTP ${response.status}`, response.status);
    return { latencyMs: Date.now() - started, models: null };
  }

  private baseUrl(): string {
    return this.connection.baseUrl.endsWith("/") ? this.connection.baseUrl : `${this.connection.baseUrl}/`;
  }
}

/** 源图是本地产物的 base64 data URI；解码为 inlineData 所需的 mimeType 与 base64。 */
function readInputImage(url: string): { data: Buffer; mimeType: string } {
  const comma = url.indexOf(",");
  const mimeType = /data:([^;]+)/.exec(url.slice(0, comma))?.[1] ?? "image/png";
  return { data: Buffer.from(url.slice(comma + 1), "base64"), mimeType };
}

/** 部分网关错误返回空响应体；用状态码兜底，保证任务失败信息可读。 */
async function errorText(response: Response): Promise<string> {
  const text = (await response.text()).trim();
  return text.length > 0 ? text : `Provider HTTP ${response.status}`;
}
