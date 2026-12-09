import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_GEMINI_LAYERIZE_MODEL, GeminiLayerizeProvider } from "./gemini-layerize.js";

const dataUri = (text: string) => `data:image/png;base64,${Buffer.from(text).toString("base64")}`;
const img = (base64: string, mimeType = "image/png") => ({ inlineData: { mimeType, data: Buffer.from(base64).toString("base64") } });

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}
const layersResponse = (parts: unknown[]) => jsonResponse({ candidates: [{ content: { parts } }] });

describe("Gemini layerize (NB3 generateContent 多图图层分解)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("提交编号式分解请求并按 z-order 解析底图与透明图层", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return layersResponse([
        { thought: true, ...img("thought") },
        img("base", "image/jpeg"),
        img("layer1"),
        { toolCall: { toolType: "MEDIA_PROCESSING" } },
        img("layer2")
      ]);
    }));

    const provider = new GeminiLayerizeProvider({ baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "secret" });
    const result = await provider.layerize({ imageUrl: dataUri("source"), prompt: "Decompose this image into 3 layers", aspectRatio: "3:4", imageSize: "2K" });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_GEMINI_LAYERIZE_MODEL}:generateContent`);
    expect(new Headers(calls[0].init?.headers).get("x-goog-api-key")).toBe("secret");
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body).toMatchObject({
      contents: [{ role: "user", parts: [
        { inlineData: { mimeType: "image/png", data: Buffer.from("source").toString("base64") } },
        { text: "Decompose this image into 3 layers" }
      ] }],
      generationConfig: { responseModalities: ["TEXT", "IMAGE"], thinkingConfig: { thinkingLevel: "high" }, imageConfig: { aspectRatio: "3:4", imageSize: "2K" } }
    });
    // background 必须省略（auto）：transparent 会把补绘底图也变透明，破坏背景层。
    expect(body.generationConfig.imageConfig).not.toHaveProperty("background");
    expect(body.generationConfig).not.toHaveProperty("imageOutputOptions");
    expect(result.base?.toString()).toBe("base");
    expect(result.layers).toHaveLength(2);
    expect(result.layers[0].toString()).toBe("layer1");
    expect(result.layers[1].toString()).toBe("layer2");
  });

  it("默认 imageSize 2K、省略 aspectRatio，并使用任务快照传入的模型 id", async () => {
    let body: Record<string, unknown> | undefined;
    let url = "";
    vi.stubGlobal("fetch", vi.fn(async (input: URL, init?: RequestInit) => {
      url = String(input);
      body = JSON.parse(String(init?.body));
      return layersResponse([img("base"), img("l1")]);
    }));
    const provider = new GeminiLayerizeProvider({ baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "k" }, { modelId: "gemini-nano-banana-3-preview" });
    await provider.layerize({ imageUrl: dataUri("source"), prompt: "p" });
    expect(url).toContain("models/gemini-nano-banana-3-preview:generateContent");
    const imageConfig = (body?.generationConfig as { imageConfig: Record<string, unknown> }).imageConfig;
    expect(imageConfig.imageSize).toBe("2K");
    expect(imageConfig).not.toHaveProperty("aspectRatio");
  });

  it("非 2xx 如实上报；空 body 回退状态码；2xx 带 error 字段也失败", async () => {
    const provider = new GeminiLayerizeProvider({ baseUrl: "https://x/v1beta", apiKey: "k" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 404 })));
    await expect(provider.layerize({ imageUrl: dataUri("s"), prompt: "p" })).rejects.toThrow("Provider HTTP 404");

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ error: { message: "content policy" } }, 400)));
    await expect(provider.layerize({ imageUrl: dataUri("s"), prompt: "p" })).rejects.toThrow("content policy");

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ error: { message: "rate limited" } })));
    await expect(provider.layerize({ imageUrl: dataUri("s"), prompt: "p" })).rejects.toThrow("rate limited");
  });

  it("响应无图时抛错，不伪造成功", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(layersResponse([{ text: "sorry" }])));
    const provider = new GeminiLayerizeProvider({ baseUrl: "https://x/v1beta", apiKey: "k" });
    await expect(provider.layerize({ imageUrl: dataUri("s"), prompt: "p" })).rejects.toThrow("no layers");
  });

  it("提交遇到 5xx 不自动重试（同步请求即计费）", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("provider busy", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GeminiLayerizeProvider({ baseUrl: "https://x/v1beta", apiKey: "k" });
    await expect(provider.layerize({ imageUrl: dataUri("s"), prompt: "p" })).rejects.toThrow("provider busy");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("probe 只发零费用 GET /models，不创建生成", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ models: [{ name: "models/gemini-nano-banana-3" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GeminiLayerizeProvider({ baseUrl: "https://x/v1beta", apiKey: "k" });
    const result = await provider.probe();
    expect(result.models).toBeNull();
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://x/v1beta/models");
    expect(String(fetchMock.mock.calls[0][0])).not.toContain("generateContent");
  });

  it("probe 非 2xx 如实报错，不伪装连通成功", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("unauthorized", { status: 401 })));
    const provider = new GeminiLayerizeProvider({ baseUrl: "https://x/v1beta", apiKey: "bad" });
    await expect(provider.probe()).rejects.toThrow("HTTP 401");
  });
});
