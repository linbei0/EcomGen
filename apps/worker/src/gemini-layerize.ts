import { IMAGE_ASPECT_RATIOS } from "@ecomgen/contracts";

/**
 * NB3 图层分解是纯 prompt 驱动：编号式点名每个元素，要求全画幅配准、不重新居中/放大/裁剪，
 * 第 1 层是移除全部主体并补绘的底图，第 2..N+1 层是各元素的透明图层。返回图序与该编号一一对齐，
 * Worker 据此按序匹配元素（API 不返回 name/bbox）。元素描述优先用识别产出的英文 promptEn。
 */
export function geminiLayerizePrompt(elements: Array<{ name: string; promptEn?: string }>): string {
  const subjects = elements.map((element) => element.promptEn?.trim() || element.name);
  const layers = [
    "a clean inpainted background with all listed subjects removed",
    ...subjects.map((subject) => `${subject} on a transparent background at its original position`)
  ];
  const numbered = layers.map((layer, index) => `${index + 1}. ${layer}`).join("; ");
  return `Decompose this image into ${layers.length} separate full-canvas registered layers (do not re-center, enlarge, or crop any layer): ${numbered}.`;
}

/**
 * 源图比例映射到 NB3 支持的最近宽高比（对数距离），锁定分解输出画布与源图一致，
 * 使图层 alpha 回贴原图时几何对齐。AUTO 不参与候选。
 */
export function nearestGeminiAspectRatio(width: number, height: number): string {
  const target = Math.log(width / height);
  let best = "1:1";
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const ratio of IMAGE_ASPECT_RATIOS) {
    if (ratio === "AUTO") continue;
    const [w, h] = ratio.split(":").map(Number);
    if (!w || !h) continue;
    const distance = Math.abs(Math.log(w / h) - target);
    if (distance < bestDistance) { bestDistance = distance; best = ratio; }
  }
  return best;
}
