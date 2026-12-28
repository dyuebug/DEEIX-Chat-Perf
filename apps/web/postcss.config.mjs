// PERF-027：Chromium 会因 :hover * 等规则重建无关代码行号和文本的辅助功能节点。
// 仅改写 Tailwind 单类目标，保留 :where 的零权重、分组名及原有媒体条件。
// .target:is(:where(.group):hover *) → :where(.group):hover .target
const groupState = /^(\.(?:\\.|[\w-])+):is\((:where\(\.group(?:\\\/[\w-]+)?\):(?:hover|focus-within|focus-visible)) \*\)$/;

const scopedGroupStates = {
  postcssPlugin: "deeix-scoped-group-states",
  OnceExit(root) {
    root.walkRules(/:is\(:where\(\.group/, (rule) => {
      const selectors = rule.selectors;
      if (selectors.some((selector) => groupState.test(selector))) {
        rule.selectors = selectors.map((selector) => selector.replace(groupState, "$2 $1"));
      }
    });
  },
};

const config = {
  plugins: ["@tailwindcss/postcss", scopedGroupStates],
};

export default config;
