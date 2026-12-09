import { describe, expect, it } from "vitest";

import { geminiLayerizePrompt, nearestGeminiAspectRatio } from "./gemini-layerize.js";

describe("NB3 图层分解 prompt 与画布比例", () => {
  it("编号式点名每个元素，第 1 层是补绘底图，要求全画幅配准不重居中", () => {
    const prompt = geminiLayerizePrompt([
      { name: "保温杯", promptEn: "the thermos bottle" },
      { name: "杯盖", promptEn: "   " }
    ]);
    expect(prompt).toContain("Decompose this image into 3 separate full-canvas registered layers");
    expect(prompt).toContain("do not re-center, enlarge, or crop any layer");
    expect(prompt).toContain("1. a clean inpainted background with all listed subjects removed");
    expect(prompt).toContain("2. the thermos bottle on a transparent background at its original position");
    // 空白 promptEn 回退到元素名，保证返回图序与元素一一对齐。
    expect(prompt).toContain("3. 杯盖 on a transparent background at its original position");
  });

  it.each([
    [1024, 1024, "1:1"],
    [1080, 1920, "9:16"],
    [1920, 1080, "16:9"],
    [1200, 1600, "3:4"],
    [1600, 1200, "4:3"],
    [2100, 900, "21:9"]
  ])("源图 %ix%i 映射到最近支持比例 %s（锁定分解画布与源图几何对齐）", (width, height, expected) => {
    expect(nearestGeminiAspectRatio(width, height)).toBe(expected);
  });
});
