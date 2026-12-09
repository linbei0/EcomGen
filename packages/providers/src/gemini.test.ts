import { afterEach, describe, expect, it, vi } from "vitest";
import { GeminiImageProvider, geminiImagesFromBody } from "./gemini.js";

describe("Gemini Nano Banana image provider", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends generateContent multimodal request and decodes inline image", async () => {
    let url = "";
    let request: RequestInit | undefined;
    vi.stubGlobal("fetch", vi.fn(async (target: URL, init?: RequestInit) => {
      url = String(target);
      request = init;
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/jpeg", data: Buffer.from("generated").toString("base64") } }] } }] }), { status: 200 });
    }));
    const provider = new GeminiImageProvider({ baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "secret" });
    const result = await provider.editImage({
      model: "gemini-2.5-flash-image",
      prompt: "edit this product photo",
      sourceImage: { data: Buffer.from("source"), filename: "source.png", mimeType: "image/png" },
      referenceImages: [{ data: Buffer.from("reference"), filename: "reference.jpg", mimeType: "image/jpeg" }],
      imageAspectRatio: "16:9",
      imageResolution: "4K",
      operation: "NATURAL_FUSION"
    });
    expect(url).toContain("models/gemini-2.5-flash-image:generateContent");
    expect(new Headers(request?.headers).get("x-goog-api-key")).toBe("secret");
    const body = JSON.parse(String(request?.body));
    expect(body).toMatchObject({
      generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: "16:9" } },
      contents: [{ parts: [{ text: "edit this product photo" }, { inlineData: { mimeType: "image/png" } }, { inlineData: { mimeType: "image/jpeg" } }] }]
    });
    expect(body.generationConfig.imageConfig).not.toHaveProperty("imageSize");
    expect(result).toMatchObject({ mimeType: "image/jpeg", image: Buffer.from("generated") });
  });

  it("uses Gemini 3 imageConfig resolution instead of ignoring the requested output quality", async () => {
    let request: RequestInit | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_target: URL, init?: RequestInit) => {
      request = init;
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { data: Buffer.from("generated").toString("base64") } }] } }] }), { status: 200 });
    }));
    const provider = new GeminiImageProvider({ baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "secret" });
    await provider.generate({ model: "gemini-3.1-flash-image", prompt: "product image", imageAspectRatio: "3:4", imageResolution: "2K" });

    expect(JSON.parse(String(request?.body))).toMatchObject({
      generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: "3:4", imageSize: "2K" } }
    });
  });

  // NB3 / NB2.1 命名不匹配 /^gemini-3/，档位判定必须走 contracts 同源家族函数，否则 imageSize 被静默丢弃。
  it.each([
    ["gemini-nano-banana-3", "8K"],
    ["gemini-nano-banana-2.1", "4K"],
    ["gemini-3-pro-image", "2K"]
  ])("下发 %s 的 imageSize 档位 %s", async (model, resolution) => {
    let request: RequestInit | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_target: URL, init?: RequestInit) => {
      request = init;
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { data: Buffer.from("img").toString("base64") } }] } }] }), { status: 200 });
    }));
    const provider = new GeminiImageProvider({ baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "secret" });
    await provider.generate({ model, prompt: "product", imageAspectRatio: "1:1", imageResolution: resolution });
    expect(JSON.parse(String(request?.body)).generationConfig.imageConfig).toMatchObject({ aspectRatio: "1:1", imageSize: resolution });
  });

  it("透明底进入 imageConfig.background，且绝不发送 v1beta 非法的 imageOutputOptions/mimeType", async () => {
    let request: RequestInit | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_target: URL, init?: RequestInit) => {
      request = init;
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: Buffer.from("rgba").toString("base64") } }] } }] }), { status: 200 });
    }));
    const provider = new GeminiImageProvider({ baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "secret" });
    await provider.generate({ model: "gemini-nano-banana-3", prompt: "isolated subject", imageAspectRatio: "1:1", imageResolution: "2K", background: "transparent", outputFormat: "png" });
    const body = JSON.parse(String(request?.body));
    expect(body.generationConfig.imageConfig).toMatchObject({ background: "transparent", imageSize: "2K" });
    expect(body.generationConfig).not.toHaveProperty("imageOutputOptions");
    expect(body.generationConfig.imageConfig).not.toHaveProperty("mimeType");
  });

  it("跳过 thought 思考图与 toolCall part，取第一张真实输出图", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [
      { thought: true, inlineData: { mimeType: "image/png", data: Buffer.from("thought-image").toString("base64") } },
      { toolCall: { toolType: "MEDIA_PROCESSING" } },
      { inlineData: { mimeType: "image/png", data: Buffer.from("real-image").toString("base64") } }
    ] } }] }), { status: 200 })));
    const provider = new GeminiImageProvider({ baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "secret" });
    const result = await provider.generate({ model: "gemini-nano-banana-3", prompt: "product" });
    expect(result.image).toEqual(Buffer.from("real-image"));
  });
});

describe("geminiImagesFromBody 多图收集（图层分解复用）", () => {
  it("按 z-order 收集全部非 thought 图，兼容 snake_case，跳过无图 part", () => {
    const images = geminiImagesFromBody({ candidates: [{ content: { parts: [
      { thought: true, inlineData: { data: Buffer.from("t").toString("base64") } },
      { inlineData: { mimeType: "image/jpeg", data: Buffer.from("base").toString("base64") } },
      { toolResponse: {} },
      { inline_data: { mime_type: "image/png", data: Buffer.from("layer1").toString("base64") } },
      { inlineData: { data: Buffer.from("layer2").toString("base64") } }
    ] } }] });
    expect(images.map((image) => image.data.toString())).toEqual(["base", "layer1", "layer2"]);
    expect(images.map((image) => image.mimeType)).toEqual(["image/jpeg", "image/png", "image/png"]);
  });

  it("无图返回空数组，不抛错（由调用方决定失败语义）", () => {
    expect(geminiImagesFromBody({ candidates: [{ content: { parts: [{ text: "no image" }] } }] })).toEqual([]);
    expect(geminiImagesFromBody({})).toEqual([]);
  });
});
