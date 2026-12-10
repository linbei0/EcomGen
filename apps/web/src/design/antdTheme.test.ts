import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { theme } from "antd";
import { describe, expect, it } from "vitest";

import { antdTheme } from "./antdTheme";

const tokensCss = readFileSync(resolve(process.cwd(), "src/design/tokens.css"), "utf8");

/** 去掉空白并统一大小写，让 rgba(217, 164, 65, 0.12) 这类写法可以稳定比对。 */
const normalize = (value: string) => value.replace(/\s+/g, "").toLowerCase();

/** 读取 tokens.css 里的自定义属性；缺失即视为 tokens.css 与主题脱节。 */
function cssVar(name: string): string {
  const match = tokensCss.match(new RegExp(`${name}:\\s*([^;]+);`));
  const captured = match?.[1];
  if (captured === undefined) throw new Error(`tokens.css 缺少 ${name}`);
  return normalize(captured);
}

function relativeLuminance(hex: string): number {
  const value = hex.replace("#", "");
  const channel = (offset: number) => {
    const raw = parseInt(value.slice(offset, offset + 2), 16) / 255;
    return raw <= 0.03928 ? raw / 12.92 : ((raw + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}

function contrastRatio(front: string, back: string): number {
  const frontLuminance = relativeLuminance(front);
  const backLuminance = relativeLuminance(back);
  return (Math.max(frontLuminance, backLuminance) + 0.05) / (Math.min(frontLuminance, backLuminance) + 0.05);
}

const token = theme.getDesignToken(antdTheme);

/**
 * 保护已复现的缺陷：种子色写成 CSS 变量时，AntD 派生不出品牌色（实测塌成近黑），
 * 琥珀主按钮也只能配白字。这些值一旦漂移，全站 AntD 组件的强调色会一起失效。
 */
describe("AntD 主题与 tokens.css 对齐", () => {
  it("品牌色族等于 tokens.css，而不是 dark 算法的派生色", () => {
    expect(normalize(token.colorPrimary)).toBe(cssVar("--accent"));
    expect(normalize(token.colorPrimaryHover)).toBe(cssVar("--accent-hover"));
    expect(normalize(token.colorPrimaryActive)).toBe(cssVar("--accent-active"));
    expect(normalize(token.colorPrimaryBg)).toBe(cssVar("--accent-subtle"));
    expect(normalize(token.colorPrimaryBgHover)).toBe(cssVar("--accent-subtle-hover"));
    expect(normalize(token.colorPrimaryBorder)).toBe(cssVar("--accent-line"));
    expect(normalize(token.colorPrimaryBorderHover)).toBe(cssVar("--accent"));
    expect(normalize(token.colorPrimaryText)).toBe(cssVar("--accent"));
    expect(normalize(token.colorPrimaryTextHover)).toBe(cssVar("--accent-hover"));
    expect(normalize(token.colorPrimaryTextActive)).toBe(cssVar("--accent-active"));
    expect(normalize(token.colorLink)).toBe(cssVar("--accent"));
    expect(normalize(token.colorLinkHover)).toBe(cssVar("--accent-hover"));
    expect(normalize(token.colorLinkActive)).toBe(cssVar("--accent-active"));
  });

  it("语义色等于 tokens.css", () => {
    expect(normalize(token.colorSuccess)).toBe(cssVar("--success"));
    expect(normalize(token.colorWarning)).toBe(cssVar("--warning"));
    expect(normalize(token.colorError)).toBe(cssVar("--danger"));
    expect(normalize(token.colorInfo)).toBe(cssVar("--accent"));
  });

  it("进入 JS 色运算的 token 没有退化成黑色", () => {
    expect(normalize(token.colorBgContainer)).toBe(cssVar("--bg-1"));
    expect(normalize(token.colorBorderSecondary)).toBe(cssVar("--line-1"));
    expect(normalize(token.colorSplit)).toBe(cssVar("--line-1"));
    expect(normalize(token.controlOutline)).toBe(cssVar("--accent-subtle"));
  });

  it("种子色不写 CSS 变量", () => {
    const seedKeys = [
      "colorPrimary",
      "colorSuccess",
      "colorWarning",
      "colorError",
      "colorInfo",
      "colorLink",
      "colorTextBase",
      "colorBgBase",
    ] as const;
    for (const key of seedKeys) {
      const value = antdTheme.token?.[key];
      expect(typeof value === "string" && value.includes("var("), `${key} 必须写字面量`).toBe(false);
    }
  });

  it("主按钮文字与琥珀底的对比度达标", () => {
    const primaryColor = antdTheme.components?.Button?.primaryColor;
    expect(typeof primaryColor).toBe("string");
    expect(contrastRatio(primaryColor as string, cssVar("--accent"))).toBeGreaterThanOrEqual(4.5);
  });
});
