// 独立浏览器运行真实下载函数，只屏蔽导航。所有正文均为合成数据。
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require(process.argv[2] || "esbuild");
const { chromium } = require(process.argv[3] || "playwright");

async function main() {
  const browser = await chromium.launch({ executablePath: process.argv[4], headless: true });
  try {
    const page = await browser.newPage();
    const file = path.join(__dirname, "../apps/web/entities/conversation/lib/conversation-export.ts");
    const { code } = esbuild.transformSync(fs.readFileSync(file, "utf8"), {
      loader: "ts", format: "iife", globalName: "audit",
    });
    await page.addScriptTag({ content: code });
    const rows = await page.evaluate(() => {
      let bytes = 0;
      const create = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        bytes = blob.size;
        return create(blob);
      };
      HTMLAnchorElement.prototype.click = () => {};
      const results = [];
      for (const n of [10, 100, 500, 1000, 3000]) {
        const dto = { conversation: { title: "mock" }, exportedAt: "2026-01-01", messages: Array.from(
          { length: n }, (_, i) => ({ id: i + 1, content: "中".repeat(4096) }),
        ) };
        const body = JSON.stringify(dto);
        const ms = [];
        for (let i = 0; i < 6; i++) {
          const copy = JSON.parse(body);
          const t = performance.now();
          window.audit.downloadConversationExport(copy);
          if (i) ms.push(+(performance.now() - t).toFixed(2));
        }
        results.push({ n, bytes, ms });
      }
      return results;
    });
    console.log(browser.version(), JSON.stringify(rows));
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
