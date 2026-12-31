// SDK 从 App 自带的 `sdk/` 解析，不走 node_modules。理由：发布包里带 node_modules
// 会把 238 MB 构建缓存塞进每个安装，而运行期真正需要的只有这一个文件。
// `sdk/app-contract/server-client.js` 由 `fetch-hana-sdk.mjs` 从本机 HanaAgent 的
// `hana-app-sdk.tgz` 平铺解出（与官方脚手架同一套结构）。
import { defineApp } from "./sdk/app-contract/server-client.js";
import { registerBoardRoutes } from "./lib/boardRoutes.js";
import { registerBoardTools } from "./lib/tools.js";

/**
 * Backend entry.
 *
 * Step 0 proved the card renders; step 1 made a drawing survive a reload;
 * step 2 added the compare-and-set write; step 3 opens the same board to the
 * agent through three tools. Everything shares one write path on purpose —
 * the app process is the only writer (开发记录 D3).
 */
export default defineApp(async (sdk) => {
  // 1.4.9（WB-127）：路由注册是异步的（本地 SDK 等 receipt.ready）。不 await 时工具会赶在路由表
  // 建好之前注册，路由注册失败也会被吞掉、启动看起来仍然成功。先等路由注册完成再注册工具。
  await sdk.routes.register((app) => registerBoardRoutes(app, sdk));
  const tools = registerBoardTools(sdk);
  for (const tool of tools) {
    await sdk.tools.register(tool);
  }
  await sdk.logger.info("[excalidraw-board] routes and tools registered", {
    dataDir: sdk.dataDir,
    // The array's length, not the function's: `registerBoardTools.length` is the
    // number of parameters it takes, which is 1 and always was.
    tools: tools.length,
  });
});
