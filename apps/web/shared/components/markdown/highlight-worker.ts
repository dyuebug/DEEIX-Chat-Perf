import { code, type HighlightOptions, type HighlightResult } from "@streamdown/code";

// 仅传递渲染数据，语法状态及其不可克隆的引用只留在工作线程。
self.onmessage = ({ data }: MessageEvent<HighlightOptions>) => {
  const send = ({ tokens, fg, bg, rootStyle }: HighlightResult) => {
    self.postMessage({ tokens, fg, bg, rootStyle });
  };
  const cached = code.highlight(data, send);
  if (cached) send(cached);
};
