import { theme, type ThemeConfig } from "antd";

/**
 * tokens.css → AntD 主题映射。tokens.css 仍是 CSS 侧的颜色事实来源，这里只负责映射。
 * 定制只走 token + components API，不改 AntD 内部 DOM。
 *
 * 两条必须记住的边界：
 *
 * 1. **参与派生的种子色必须写字面量。** AntD 会拿 colorPrimary 一类种子在 JS 里算出整族派生色，
 *    而 FastColor 解析不了 `var(--x)`（实测算成 #000000），整族会塌成近黑；同时 alias.js 会把种子键
 *    从 override 里删掉，`token` 覆盖不了它们的最终值。所以种子写 tokens.css 的字面量，
 *    再由 pinBrand 这段第二 derivative 把品牌色族钉回同一份字面量（dark 算法默认会把主色压暗）。
 *
 * 2. **进入 JS 色运算的 token 必须是可解析色值。** alias.js 用 getAlphaColor 算 colorSplit / controlOutline，
 *    Button 用它算各预设色的阴影色，DatePicker 会对 colorPrimary 做 lighten。
 *    因此 colorBgContainer、colorBorderSecondary、colorPrimaryBg 写字面量；
 *    其余中性色继续用 CSS 变量覆盖（它们的派生值会偏灰紫）。
 *
 * 组件级 token（components.X）只被原样输出、不参与派生，可以放心用 CSS 变量。
 */

/** 与 tokens.css 一一对应的字面量；antdTheme.test.ts 会校验它们没有漂移。 */
const BRAND = {
  accent: "#d9a441",
  accentHover: "#e4b45a",
  accentActive: "#c2902f",
  accentSubtle: "rgba(217, 164, 65, 0.12)",
  accentSubtleHover: "rgba(217, 164, 65, 0.2)",
  accentLine: "rgba(217, 164, 65, 0.4)",
  success: "#5fa87c",
  warning: "#d98e41",
  danger: "#d95f4e",
  bgBase: "#0d0d0f",
  bgContainer: "#131316",
  textBase: "#edece6",
  line: "rgba(237, 236, 230, 0.08)",
} as const;

/** dark 算法会把主色压暗、bg/border 压深，这里把品牌色族钉回 tokens.css 的取值。 */
const BRAND_PINS = {
  colorPrimary: BRAND.accent,
  colorPrimaryHover: BRAND.accentHover,
  colorPrimaryActive: BRAND.accentActive,
  colorPrimaryBg: BRAND.accentSubtle,
  colorPrimaryBgHover: BRAND.accentSubtleHover,
  colorPrimaryBorder: BRAND.accentLine,
  colorPrimaryBorderHover: BRAND.accent,
  colorPrimaryText: BRAND.accent,
  colorPrimaryTextHover: BRAND.accentHover,
  colorPrimaryTextActive: BRAND.accentActive,
  colorSuccess: BRAND.success,
  colorWarning: BRAND.warning,
  colorError: BRAND.danger,
  colorInfo: BRAND.accent,
  colorLink: BRAND.accent,
  colorLinkHover: BRAND.accentHover,
  colorLinkActive: BRAND.accentActive,
} as const;

type MappingAlgorithm = typeof theme.darkAlgorithm;

/** 必须是模块级稳定函数：createTheme 按函数引用缓存主题实例。 */
const pinBrand: MappingAlgorithm = (_seed, mapToken) => ({
  ...(mapToken ?? ({} as ReturnType<MappingAlgorithm>)),
  ...BRAND_PINS,
});

export const antdTheme: ThemeConfig = {
  algorithm: [theme.darkAlgorithm, pinBrand],
  token: {
    // 种子：必须字面量（边界 1）
    colorPrimary: BRAND.accent,
    colorSuccess: BRAND.success,
    colorWarning: BRAND.warning,
    colorError: BRAND.danger,
    colorInfo: BRAND.accent,
    colorLink: BRAND.accent,
    colorBgBase: BRAND.bgBase,
    // 让派生的 fill / 占位符 / 禁用文本带暖调，而不是从纯白起算
    colorTextBase: BRAND.textBase,
    // 进入 JS 色运算，必须可解析（边界 2）
    colorBgContainer: BRAND.bgContainer,
    colorBorderSecondary: BRAND.line,
    // 其余中性色：派生值偏灰紫，用 CSS 变量覆盖回 tokens.css
    colorBgElevated: "var(--bg-2)",
    colorBgLayout: "var(--bg-0)",
    colorBgSpotlight: "var(--bg-3)",
    colorBorder: "var(--line-1)",
    colorText: "var(--text-1)",
    colorTextSecondary: "var(--text-2)",
    colorTextTertiary: "var(--text-3)",
    colorFillAlter: "var(--bg-2)",
    fontSize: 13,
    borderRadius: 8,
    fontFamily:
      "system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif",
    fontFamilyCode: "'JetBrains Mono', ui-monospace, Consolas, monospace",
  },
  components: {
    Button: {
      primaryShadow: "none",
      // 琥珀底配深字才达标；默认取 colorTextLightSolid（白字），对比度约 2:1
      primaryColor: BRAND.bgBase,
      dangerColor: "#ffffff",
      textHoverBg: "var(--bg-3)",
    },
    Modal: { contentBg: "var(--bg-2)" },
    Drawer: { colorBgElevated: "var(--bg-1)" },
    Menu: {
      dangerItemColor: "var(--danger)",
      dangerItemHoverColor: "var(--danger)",
      dangerItemSelectedColor: "var(--danger)",
      dangerItemActiveBg: "color-mix(in srgb, var(--danger) 18%, var(--bg-2))",
      dangerItemSelectedBg: "color-mix(in srgb, var(--danger) 18%, var(--bg-2))",
    },
    Upload: { colorFillAlter: "var(--bg-2)" },
    Tabs: { itemSelectedColor: "var(--accent)" },
    /*
     * 进度与滑杆的填充色仍显式给出：派生色板按 dark 算法算出来比品牌色暗，
     * 而这两处是"进度"这一信息的唯一载体，必须是全屏最明确的强调。
     */
    Progress: { defaultColor: "var(--accent)", remainingColor: "var(--bg-3)" },
    Slider: {
      railBg: "var(--line-2)",
      railHoverBg: "var(--line-2)",
      trackBg: "var(--accent)",
      trackHoverBg: "var(--accent-hover)",
      handleColor: "var(--accent)",
      handleActiveColor: "var(--accent-hover)",
      handleActiveOutlineColor: "var(--accent-subtle)",
      handleColorDisabled: "var(--text-3)",
      trackBgDisabled: "var(--line-2)",
    },
  },
};
