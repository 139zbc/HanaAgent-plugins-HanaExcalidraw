# 白板 · Excalidraw for HanaAgent

 把 [Excalidraw](https://excalidraw.com) 搬进 HanaAgent，让你和 Agent 共用同一块画板。

 - 仓库：<https://github.com/139zbc/HanaAgent-plugins-HanaExcalidraw>
 - 宿主项目 HanaAgent：<https://github.com/liliMozi/openhanako>
 - App id `hana-excalidraw` ｜ 本机已安装 `1.4.2`（未发布；本机已安装 `1.4.0`，未发布；已发布稳定版 `1.3.3`） ｜ 最低宿主版本 `0.1028.0` ｜ Manifest `manifestVersion: 2`

> 版本状态：`1.3.3` 为已发布稳定版；`1.4.0` 由 `experiment/excalidraw-next`（基线 `3e4d78a`）的已验收改动在本机升版并打包（包在 `白板/releases/1.4.0/`），已在本机安装，未发布到仓库或市场；`1.4.1` 核心实机验收通过（WB-002 未复现，属观察，边界场景待测），未安装；`1.4.2` 已在本机安装（未发布；包在 `白板/releases/1.4.2/`），尚未发布到仓库或市场。

## 1.4.2 本机已安装（未发布）

- **版本**：`manifest.json` / `package.json` / `package-lock.json` 根版本同步为 `1.4.2`；不升级依赖，范围仅限两处文案修复（WB-018 / WB-019）。
- **修复**：
  - **分享选板文案（WB-018）**：分享成功提示改为“已分享画板「…」，预览卡将自动加载该画板”，`board_share` 描述不再声称需在卡片里选板（只有解析不到时才退回选择列表）；`board_render` 的 `boardId` 参数说明改为直接传 id，不必先分享。
  - **冷启无页面时的任务文案（WB-019）**：`board_render` / `board_draw_mermaid` 返回的预览卡提示改为“任务已创建，正在等待预览卡加载。加载完成后将自动执行，无需重复提交。”，不再让用户手动打开卡片，也不再显示等待时长；工具描述同步改为卡片加载后自动执行。
- **验证**：`tasks-141` 42 项通过；`index.js`、`lib/*.js`、`src/*.js` 语法检查通过；正式 `npm run build` 通过；官方静态校验与归档校验均 0 错 1 警告（既有 `DYNAMIC_DEPENDENCIES_NOT_PROVEN`）；官方打包器（发布者 `139zbc`）输出 893 个文件、`20,928,616` 字节，逐文件与暂存源一致，包内无 `node_modules` / `src` / `tests` / `.git` / 根单引号文件。
- **安装与实机验证（主会话）**：正式管理器记录 `stg_816acf4c71cb0ef8` 状态 `installed`；已安装 `manifest` 版本 `1.4.2`；`lib/tools.js` 两处文案已核对；宿主 / Agent 为 on；`board_list` 真实调用成功。
- **验收边界**：`1.4.2` 已在本机安装并完成上述实机核对，其余完整回归未在本机重跑；`1.4.1` 核心实机验收通过，WB-002 未复现仅为观察，边界场景仍待测。

## 1.4.1 开发候选（未安装、未发布）

- **版本**：`manifest.json` / `package.json` / `package-lock.json` 根版本已同步为 `1.4.1`；锁定依赖不变。当前为开发候选，未安装到真实 Hana、未发布。
- **实现**：
  - **外部文档安全 ID**：外部标识存入 `board-external-identities.json`（需随 `app-data/hana-excalidraw` 一起备份）；重复 ID 拒绝。
  - **图层保真**：回写保留原有图元图层顺序。
  - **并发**：任务是内存任务表（最多 64 条 / 10 分钟）、45 s 租约、轮询 15 s、同板优先；结果只领取一次。
  - **页面任务与配对**：`board_render` / `board_draw_mermaid` 有执行页面时直接返回结果；无页面（含冷启）时由工具返回预览卡 + `taskId`，新增 `board_task_status({ taskId, waitMs?, cardInstanceId? })`；明确的卡实例配对为可选，不猜；未完成不重发写入；后端重启后先回读再决定是否重发。`board_share` 同样返回 `taskId`，预览卡可接任务且不改用户活动画板；有 `?board=` 即自动展示，仅缺少有效参数且无记忆、未显式绑定时需在卡里选板。
  - **独立文本字段**：独立 `text` 元素的内容用 `text`，不要用 `label`。
- **验证**：1.4.1 首次构建静态校验 0 错 1 警告；隔离浏览器 6 轮通过（模拟任务服务）；`task-host-141` 真实前后端 + 模拟宿主 6 阶段 108 条断言通过（含冷启、双卡 / 双任务像素隔离、未选板、重复上报幂等、跨板 Mermaid 不切活动画板）；新层级 15 项、并发隔离 17 项、后端 42 项通过；20 套 295 项通过（174 历史回归 + 114 新增 + 7 原型）；官方静态校验 0 错 1 警告；原版 `smoke` 后端 `loaded`、Windows Electron 退出 `-1` 未通过；参数顺序辅助复验三页渲染握手成功，但 `board` / `standalone` 各 4 条字体 `ERR_CACHE_MISS` 和 2 条隔离接口警告，未通过，非正式验收。
- **已知未决**：WB-002 原卡占位未解决。

## 1.4.0（已在本机安装，未发布）

- 内核换成 `@excalidraw/excalidraw` `0.18.0-6917251`：导出改走 `exportScene`（大图 PNG 分块栅格化、SVG 内嵌场景），新版持久化字段纳入内容指纹，字体基址改为 `./assets/`；字体子集 / PNG / 缩略图 Worker 由 Vite 拆成独立分包，取不到 Worker 时回退主线程且导出字节不变。
- 新图元与能力：原生便签 `stickynote`、箭头 v2 锚点、箭头标签位置 `lp`、基数箭头（`head` / `startHead`）、新版分块 PNG 导出；紧凑格式、`board_check` 与读写往返同步支持。
- 本机验证（1.4.0 基线）：正式 `npm run build` 通过；官方静态校验 0 错误、1 条既有动态依赖警告；14 套测试全部通过；`smoke` 与原版基线一样在 Windows UI 环节不通过。
- 兼容性提醒：旧内核 0.18.1 读新版画板会丢弃便签、便签标签脱离、绑定到便签的箭头断开，**不可声称无损回退**；升级前与回退前分别备份 `<HANA_HOME>/app-data/hana-excalidraw/boards/`。

## 最近更新（1.3.3，已发布）

- 非法画板 ID 现在返回 400 错误体；不支持硬链接的文件系统也能新建和改名画板。
- 大画板响应改为逐段输出，不再整份序列化；显示文件位置优先复用摘要缓存。

### 1.3.2

- 大画板响应按需分块传输，每块不超过 64 KiB，避免整块 JSON 超过宿主源块限制导致加载失败。

### 1.3.1

- 多图白板的编辑变化检测不再重复序列化图片；未变化的同步请求只返回修订状态。
- 修复图片资源重映射、并发同名改名、外部文件替换及冲突处理中可能出现的保存错误。
- 草稿按画板索引读取，合并尚未执行的重复写入；摘要列表复用未变文件的摘要。

### 1.3.0

- **包体从 108 MB 降到 21 MB。** SDK 改为从 App 自带的目录解析，不再随包携带 `node_modules`。
- **应用中心只留一张卡片。** 「白板预览」不再作为独立卡片出现；对话里的白板预览卡由 Agent 投出，不受影响。
- **侧栏对齐对话目录。** 条目改为两行（标题 + 「来源 · 时间」），行右侧新增重命名与删除按钮，鼠标移入该行时显示。
- **预览卡在画布左上角显示当前画板名。**


---
<img width="3260" height="1755" alt="image" src="https://github.com/user-attachments/assets/e4ce5bfe-e412-4c55-9808-4e6336010e80" />
<img width="3260" height="1755" alt="image" src="https://github.com/user-attachments/assets/25846a13-bd87-45f2-8da9-07782b3ad1c0" />



## 这是什么

AI 画图的老问题是画完就断：图在对话框里，改不了、存不住、也传不到你正在写的那份文档里。这个插件的立场是——**画板归你，Agent 只是个手比你快的同桌**。

它在 HanaAgent 里装了一块真正的 Excalidraw 画布，三件事因此成立：

1. **你画的就是文件。** 每块画板是磁盘上一个标准的 `.excalidraw` 文件，可以拷出来用 Excalidraw 本体打开，也可以把别的 `.excalidraw` 拷进来。
2. **两边同时画不打架。** 你落笔时 Agent 正在写的图不会被清空，Agent 改图时你的手绘也保住——后端按元素 `id` 合并，同 id 的元素保留笔迹随机种子、图层顺序和箭头绑定，所以 Agent 动过的框看起来仍像同一支笔画出来的。
3. **Agent 画完会自己看一眼。** 它能结构自检（箭头有没有真的吸在框上、标签有没有真的绑在容器里），也能把画板渲染成 PNG 读回来看，于是「挤不挤、文字有没有被裁」这类问题在交给你之前就被发现了。

一句话验收：**你说「画个用户注册流程图」，画板上出现这张图；你接着在上面手绘；再说「把审批那步挪到登录之后」，图真的动了，而你画的东西还在。**

---

## 主要功能

### 画布

| 能力 | 说明 |
| --- | --- |
| 整页画布 | 以整页卡片呈现，左侧导航有固定入口；可从卡片拖出独立窗口（默认 1440×900） |
| 原生手绘 | Excalidraw `0.18.0-6917251` 的全部手绘能力：选择、箭头、图形、文本、自由绘制、便签、素材库、缩放、撤销重做 |
| 画板管理 | 左侧功能面板：新建、重命名、拖拽排序、删除（鼠标拖整行，触屏长按起拖） |
| 图片 | 支持画布插图、粘贴与拖入；图片数据随画板保存，预览、PNG / SVG 导出和 Agent 渲染使用同一份资源 |
| 自动保存 | 停止操作约 1.2 秒后落盘，刷新 / 重开 / 重启都还在 |
| 自动取景 | 打开或切换画板时自动把图框进视野；缩放和滚动位置不落盘，不会让内容「跑掉」 |
| 空转不写盘 | 视图变化、重复保存同一份内容都不写文件、不涨版本号（按内容指纹判定） |
| 导出 | 走 `exportScene` 导出 PNG / SVG（内嵌场景，可重新作为图元打开）；大图 PNG 由内核分块栅格化，子集化 / PNG / 缩略图由各自独立的 Worker 分包完成，取不到 Worker 时回退主线程且导出结果一致。保存位置由宿主弹窗让你选；取消、重名冲突、浏览器接管下载会分别提示 |
| 主题跟随 | 画布明暗跟随宿主应用主题；你手动挑的画布底色会被保留，不被主题覆盖 |
| 可移植 | 一板一文件：`<App 数据目录>/boards/<id>.excalidraw`，标准 Excalidraw 格式（`version: 2`）+ 一个宿主自己的 `hana` 元数据键（Excalidraw 忽略未知键，文件照常能打开） |

### Agent 侧：11 个工具

**画板与文件**

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `board_list` | 无 | 列出所有画板（id、rev、图元数、最后修改者） |
| `board_create` | `title`（必填） | 新建空白画板，返回 `boardId` |
| `board_rename` | `boardId`、`title` | 改显示名，不动图元 |
| `board_delete` | `boardId` | 删除任意画板（包括 `main`） |

**读写**

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `board_get` | `boardId` | 读整块画板的图元和 `rev`。**任何修改前都必须先读** |
| `board_write` | `elements`（必填）、`baseRev`（必填）、`boardId`、`appState` | 写完整图元列表（全量替换，不是增量补丁）。写完自带一次结构自检 |
| `board_draw_mermaid` | `mermaid`（必填）、`title`、`boardId`、`mode` | 用 Mermaid 画流程图 / 时序图 / 类图 / 状态图 / ER 图 / 甘特图 / 思维导图。有执行页面时直接返回结果；无页面时返回预览卡 + `taskId` |

读写工具省略 `boardId` 时，仅当只有一张画板才自动选中；多张时需明确指定，空列表时先 `board_create`。写入不会隐式创建画板。

**自检与预览**

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `board_check` | `boardId` | 纯静态结构检查：箭头两端是否真的绑定、标签是否真的绑在容器里、绑定有没有指向不存在的元素、`points` 首点是否合法。**不需要打开卡片，也不花钱** |
| `board_render` | `boardId` | 把画板渲染成 PNG 并返回文件路径，Agent 读回来看图。有执行页面时直接返回结果；无页面时返回预览卡 + `taskId`。返回值里会说明图源是 `live`（实时画布）还是 `disk`（保存的文件） |
| `board_share` | `boardId`、`note` | 创建只读预览卡并返回 `taskId`；有 `?board=<安全 id>` 即自动展示，仅缺少有效参数且无记忆、未显式绑定时需在卡内选板，选择按卡实例落盘；预览卡可接任务，不改用户活动画板 |
| `board_task_status` | `taskId`、`waitMs`、`cardInstanceId` | 查 / 等页面任务的结果。按工具 / 宿主明确返回的 `cardInstanceId` 配对，不猜；未完成不要重发写入，过期或重启后先回读画板 |

### Mermaid 画图

流程图、时序图这类有固定结构的图，写 Mermaid 比让模型手算坐标可靠得多：Mermaid 自己排版，间距、连线走向、箭头吸附、标签绑定都是对的。

```
flowchart TD
  A[开始] --> B{格式正确?}
  B -->|是| C[输入验证码]
  B -->|否| D[格式错误]
```

两个行为上的约定，值得你放心：

- **默认新建一个画板文件，不动你已有的任何文件。** 只有你明确点名（「改一下 xx」「加到 xx 里」）时才会写进那个已有画板。
- 转换由卡片页完成（排版需要真实浏览器）：有打开的白板页面时直接返回结果；没有页面时工具返回预览卡 + `taskId`，卡片打开后接着执行，已有 pending 按 `taskId` 用 `board_task_status` 查结果，无需预先开卡或重复分享，不猜配对、不重发写入。

### 自检闭环

Agent 画的时候是看不见图的。两个工具把这件事补上：

```
board_draw_mermaid  →  board_check（便宜：结构对不对）  →  board_render（贵：好不好看）
```

`board_render` 需要打开的卡片页面（后端没有画布）。有执行页面时直接返回结果；没有页面时工具返回预览卡 + `taskId`，用 `board_task_status` 等结果。主画板页面可渲染当前实时画布，也可从磁盘读取其他画板；已选板的只读预览页也可从磁盘读取目标板。预览卡有 `?board=` 即自动展示（仅展示指定，非授权），仅缺少有效参数且无记忆、未显式绑定时需在卡片里选板，随后按实例记住选择。

### 随包 skill

安装后自动注册一份 skill（`skills/excalidraw/SKILL.md`）：什么时候该画图、优先用 Mermaid、用哪 7 种图元（含原生便签 `stickynote`）、语义配色表、字号层级、为什么分支上的「是 / 否」要写在箭头上而不是画成独立文字、以及画完要自检。模型对 skill 的遵循度明显高于工具描述，所以规则放在 skill 而不是塞进工具签名。

### 并发与一致性

- `board_write` 必须传 `baseRev`，正常写入使用 `board_get` 返回的 `rev`。版本过期会被拒绝并返回当前版本。只有用户明确确认强制覆盖时，才可显式传 `null` 跳过版本检查。
- 冲突不自动合并。Agent 被拒后会重新读一次再改；你的手绘不会被合并逻辑搅乱。
- 后端进程是画板内容的唯一写者，页面和工具走同一条写入路径。
- 页面任务（渲染 / Mermaid / 预览卡）按 `taskId` 与 `cardInstanceId` 唯一配对，一个结果只领取一次；未配对时不按「最新任务」或「最后一次分享」猜测。

---

## 安装 / 获取

### 方式 A：装打包好的包（普通用户）

包在仓库的 [Releases](<https://github.com/139zbc/HanaAgent-plugins-HanaExcalidraw/releases>) 里，取最新的那个。文件命名规则：
```
app-hana-excalidraw-<version>.zip        应用包
app-hana-excalidraw-<version>.entry.json 宿主安装用的扩展索引条目
```

1. 下载 Releases 里最新的 `app-hana-excalidraw-<version>.zip`。
2. 在 HanaAgent 的扩展 / 应用管理里导入这个包。
3. 确认权限弹窗（见[配置说明](#配置说明)），然后 reload。

### 方式 B：从源码构建

```bash
git clone https://github.com/139zbc/HanaAgent-plugins-HanaExcalidraw.git
cd HanaAgent-plugins-HanaExcalidraw          # 仓库根就是插件本体：目录名必须字面等于 app id
npm install
npm run build        # Vite 构建，产物输出到 ui/
npm run validate     # 官方静态校验
```

- `@hana/app-sdk` 与 `@hana/plugin-sdk` 由 HanaAgent 发行版以 `.tgz` 携带（`<HANA_HOME>/skills/hana-app-creator/assets/sdk/`）。`package.json` 用 `file:./sdk/…` 引用它们，而 `sdk/` 不入库；`npm install` 会先跑 `preinstall`（`fetch-hana-sdk.mjs`）把这两个 tgz 从**你本机的 HanaAgent** 取到 `sdk/`，并把 `hana-app-sdk.tgz` 里的 `package/dist/*` 平铺解到 `sdk/`。所以前提只有一个：装了 HanaAgent。HanaAgent 装在非常规位置时用 `HANA_HOME=/path/to/.hanako npm install`，或手动执行 `npm run sdk:fetch`。
- 也可以用 `npm ci`：已独立对官方源验证通过，但要求本机 `sdk/` 里的两个 `.tgz`（当前为 `@hana/app-sdk` 1.6.83-beta、`@hana/plugin-sdk` 0.0.0）与 `package-lock.json` 记录的版本和完整性哈希一致；不一致时会直接失败。
- 构建产物必须落在 `ui/`，宿主从 `/api/apps/hana-excalidraw/ui` 这个静态基址加载资源。
- **`node_modules/` 不进打包产物**（v1.2.3 起）。运行期的 SDK 由 `index.js` 从 `./sdk/app-contract/server-client.js` 解析，`node_modules` 退化为纯构建缓存。打包器不提供排除选项，所以打包要先 `robocopy` 到暂存目录（目录名必须字面等于 app id）并排除 `node_modules` 与 `.git`，同时别把源码根的临时件（如误生成的零字节文件）带进去，再对暂存目录打包。
- 入口 html（`board.html` / `preview.html` / `sidebar.html` / `standalone.html`）必须放在**插件根目录**，不能进子目录，否则构建产物的相对路径会让 manifest 里的 `route` 指空。
- 校验脚本走宿主 app 工具链（`%HANA_APP_TOOLS_ROOT%\scripts\validate-app.mjs`）

### 安装位置

```
<HANA_HOME>/apps/hana-excalidraw/   # 宿主从这里加载，目录名必须 == manifest 里的 id
```

---

## 快速上手

### 1. 打开画板

左侧导航点进「白板」。打开上次使用且仍存在的画板，否则打开列表第一张；没有画板时显示新建入口。在空白处随手画两笔，等一两秒，看左侧面板的 `rev` 数字往上跳——那就是落盘了。

### 2. 让 Agent 画图

在对话里直接说人话：

| 你说 | 会发生什么 |
| --- | --- |
| 「用 Mermaid 画个用户注册流程图」 | Agent 新建一个画板文件，把 Mermaid 文本转成图元写进去，箭头绑定到各个形状 |
| 「画个架构图」 | 同上，Agent 会自己选 Mermaid 还是手写坐标 |
| 「把审批那步挪到登录之后」 | Agent 读当前图 → 改坐标 → 写回，你手绘的部分原样保留 |
| 「给这张图加一条超时重试的分支」 | Agent 沿用已有元素 id 新增线，笔迹和图层不动 |
| 「这几点讲的是三件事，分开画三张板」 | Agent 用 `board_create` 拆成多块画板，而不是把不相干的东西塞进一张 |
| 「检查一下刚才那张图有没有画歪」 | Agent 跑 `board_check`，告诉你箭头绑定、标签绑定有没有断 |
| 「你自己看一眼这张图挤不挤」 | Agent 跑 `board_render` 出 PNG 并读回来看 |
| 「把画板发到对话里」 | Agent 调 `board_share`，聊天流里出现一张只读画板卡，带缩放控件 |
| 「列出我有几块画板」 | Agent 调 `board_list` |

Agent 只在**值得画**的时候画：三个以上部件交互、多步流程、有分支决策、要对比两种方案。两三行列表能说清的，它会说而不画。想看图就直接说「画」「图」「可视化」。

### 3. 手动调工具（进阶）

Agent 用的就是下面这些工具。先读：

```jsonc
// board_get  {}
// → "board main  rev=12  8 个图元  {\"rectangle\":6,\"arrow\":2}\nappState: {...}\n\nelements:\n[...]"
```

再写（`baseRev` 用上一步读到的 `rev`）：

```jsonc
// board_write
{
  "baseRev": 12,
  "elements": [
    { "id": "reg-start",  "t": "ellipse",   "x": 435.5, "y": 171, "w": 180, "h": 66,
      "s": "#c2410c", "bg": "#fed7aa", "clean": true, "label": "开始" },
    { "id": "reg-phone",  "t": "rectangle", "x": 425.5, "y": 330, "w": 200, "h": 66,
      "s": "#1e40af", "bg": "#dbeafe", "clean": true, "label": "输入手机号" },
    { "id": "ar-1",       "t": "arrow",     "from": "reg-start", "to": "reg-phone" }
  ]
}
```

### 元素格式

工具读写的是**紧凑格式**，不是 Excalidraw 完整 JSON（完整格式每个元素近 30 个字段，一半是配色和元数据，模型碰它们只会添乱）。后端补全 seed、版本号和颜色默认值。`board_get` 也可能带回 `image` / `freedraw` / `frame` 等工具不能新建的图元，回写时原样带上它们的 `id` 与字段。

必填：`id`、`t`、`x`、`y`、`w`、`h`

| 字段 | 含义 |
| --- | --- |
| `id` | 唯一标识。**改已有元素时必须沿用原 id**，笔迹和绑定才保得住 |
| `t` | 图元类型：`rectangle` / `ellipse` / `diamond` / `stickynote` / `arrow` / `line` / `text` |
| `x` `y` | 左上角坐标，建议用 `.5` 结尾对齐像素 |
| `w` `h` | 宽高（`arrow` 用 `from`/`to` 时自动算出；便签最小 75×75） |
| `label` | **写在形状里的文字**。双击形状就能改，拖形状字跟着走；**箭头也能写**，分支上的「是 / 否」就该这么写；带 `lp` 可定位在箭头路径上 |
| `text` | 仅独立 `text` 元素（标题、图例、游离注释） |
| `s` / `bg` / `lc` | 描边色 / 填充色 / label 文字色 |
| `lfs` / `fs` | label 字号（形状内默认 20，箭头上默认 16）/ text 字号（默认 20） |
| `from` / `to` | 仅 `arrow` / `line`：两端元素的 id。`arrow` 会绑定并跟随节点；`line` 只按两端算几何、不保存绑定（要跟随请用 `arrow` + `head: "none"`） |
| `pts` | 连线点，形如 `[[0,0],[60,40]]`，首点必须是 `[0,0]`；多段折线写多个点（带 `from`/`to` 时保留折弯，两端绑定仍由 `from`/`to` 决定） |
| `head` / `startHead` | `arrow` / `line` 两端箭头头部。`head` 默认 `arrow`，`"none"` 为无箭头；基数箭头（ER 图）可取 `cardinality_one` / `cardinality_many` / `cardinality_one_or_many` / `cardinality_exactly_one` / `cardinality_zero_or_one` / `cardinality_zero_or_many`，旧名 `crowfoot_one` / `crowfoot_many` / `crowfoot_one_or_many` 自动改写；其他：`bar` / `circle` / `circle_outline` / `triangle` / `triangle_outline` / `diamond` / `diamond_outline` |
| `lp` | 仅带 `label` 的 `arrow` / `line`：标签在整条路径上的位置，按弧长归一化，`0` 起点、`0.5` 中间、`1` 终点；不写则居中 |
| `bh` | 仅 `stickynote`：便签基准高度 `baseHeight`（内容变多时高度在其上增长）；新建默认等于 `h`，回写时沿用 `board_get` 给的值 |
| `dash` | `"dashed"` = 返回 / 异步 / 回环，`"dotted"` = 弱依赖 |
| `op` / `clean` | 透明度 0–100 / 干净直线（技术图建议默认加） |

`stickynote` 是 Excalidraw 原生便签：始终实底（默认 `#ffdf6b`）、描边 `#1e1e1e`、最小 75×75，靠 `label` 写内容。`board_get` 中的箭头绑定是 v2 锚点（`fixedPoint` + `mode`）；紧凑格式仍用 `from` / `to` 表达，旧 `focus` / `gap` 锚点原样保留交给内核迁移。

**判断标准：这个词会跟着图形动吗？会就用 `label`，不会才用独立 `text`。** 分支上的「是」写成独立文字看起来对，但它只是一串坐标——你一拖框，它就留在原地对着一条已经跑掉的线。

### 4. 导出

功能面板底部两个按钮：导出 PNG / SVG。两者都走 `exportScene` 并内嵌场景（PNG 的 `tEXt` 块 / SVG 注释），重新打开仍是可编辑图元；大图 PNG 超过单画布边长上限时由内核分块（tile）栅格化，分块与字体子集在独立的 Worker 分包里运行，Worker 不可用时回退主线程，导出字节不变。导出固定 1× 缩放并显式指定背景，避免高分屏改变输出尺寸。宿主会弹保存对话框让你选位置。宿主无法弹框时会退回写入应用目录，并在提示里说明。

---

## 配置说明

### 权限 / 能力

清单里声明了三项能力，安装或 reload 时宿主会弹权限确认：

| 能力 | 用途 | 不授权会怎样 |
| --- | --- | --- |
| `app/tools.expose-to-model` | 让模型能看到并调用上面那 11 个工具 | Agent 完全无法读写画板 |
| `app/resources.write` | 导出时由宿主弹窗让你选保存位置 | 导出只能退回写入应用目录 |
| `app/process.spawn` | 侧栏条目菜单「打开文件所在位置」调用系统文件管理器（`explorer.exe` / `open` / `xdg-open`）打开画板所在目录 | 菜单提示没能打开，并给出画板文件路径与链接 |

### 数据存放

```
<App 数据目录>/boards/<id>.excalidraw   # 画板内容，一板一文件
<App 数据目录>/exports/                 # board_render 的出图、导出的回退位置
```

- 内容走文件，不走聊天状态快照（宿主单快照上限 24 KiB，装不下一张图）。
- 宿主存储里只留信号键：当前在看哪块板、Agent 写入后的变更广播。内容与信号各走各的路，不是同一份数据的两个副本。
- **备份**：直接拷 `boards/` 目录即可。路径在 `<HANA_HOME>/app-data/hana-excalidraw/`，而 HANA_HOME 默认是 `~/.hanako`——Windows 上是 `C:\Users\<你的用户名>\.hanako\app-data\hana-excalidraw\boards\`。换机器时把整个 `app-data/hana-excalidraw` 拷过去即可，画板是标准 `.excalidraw` 文件。

### 运行前提

`board_draw_mermaid` 与 `board_render` 需要**至少一个打开的白板页面**（白板卡片或聊天里的只读预览卡）——这两步的排版与栅格化必须由真实浏览器完成。有执行页面时直接返回结果；没有页面时工具会返回一张预览卡和 `taskId`，卡片打开后接着执行，用 `board_task_status({ taskId, waitMs?, cardInstanceId? })` 取结果（`cardInstanceId` 只传工具 / 宿主明确给出的那个，不猜）。`board_render` 只能拿到**页面持有的**画板：白板页面持有当前打开的那一块，预览卡持有它自己那块（但预览卡能按 id 读任意板，见上文）。其余工具（读写、列表、删除、结构自检、任务状态）纯后端，随时可用。

### 开发期环境变量

| 变量 | 用途 |
| --- | --- |
| `HANA_APP_TOOLS_ROOT` | `validate` / `smoke` 脚本使用的宿主 app 工具链路径 |

### 页面级自诊断

卡片页带内联启动诊断：页面起不来时会把原因写进 `window.__boardDiag` 并改文档标题。排障先看这两处。

---

## 兼容性与依赖

| 项 | 版本 / 说明 |
| --- | --- |
| 宿主 HanaAgent | `minAppVersion: 0.1028.0` |
| Manifest | `manifestVersion: 2`（v2 App） |
| Hana App SDK | `@hana/app-sdk` 1.6.83-beta / `@hana/plugin-sdk` 0.0.0（均 Apache-2.0）——**不在 npm 上**，随 HanaAgent 发行版以 `.tgz` 提供，`npm install` 时自动取到 `sdk/`；运行期入口直接从 `sdk/app-contract/server-client.js` 解析。`npm ci` 需本机 `sdk/` 与 `package-lock.json` 锁一致 |
| Excalidraw | `@excalidraw/excalidraw` 精确锁定 `0.18.0-6917251`（MIT，ESM；候选构建，`package.json` 与锁文件均为精确版本） |
| Mermaid | 画流程图 / 时序图等；每种图一个懒加载分块，不进首屏 |
| React | `react` / `react-dom` `19.2.0`（Excalidraw 的 peer 范围 17/18/19） |
| 构建 | Vite `^7` + `@vitejs/plugin-react` `^5`（仅构建期，运行时不依赖） |
| Node | v26.12.1（当前开发验证环境） |
| 平台 | 开发与验证都在 Windows 11 上完成，macOS / Linux 未实测 |

几条硬性事实：

- **离线可用（但内核会探测外部字体地址）。** 卡片页面没有外网权限；字体（9 个族、234 个子集文件）与其他静态资源全部自托管，字体源为 `node_modules/@excalidraw/excalidraw/dist/prod/fonts`，构建原样拷到 `ui/assets/fonts/`；入口页把 `EXCALIDRAW_ASSET_PATH` 设为 `./assets/`，内核在其下拼 `fonts/<族>/<文件>.woff2`。内核为未内置/未使用字体仍会探测 `https://esm.sh/...` 等外部地址；实测这些外网探测会被拦截（零字节），已使用字体全部本地加载，离线可用。不要理解为运行期完全不发起外部请求。
- **`node_modules` 不随包携带**（v1.2.3 起），安装时不执行 `npm install`；运行期只依赖 App 自带的 `sdk/`。
- 本机已安装的 `1.4.0` 包：`app-hana-excalidraw-1.4.0.zip` 20,896,095 字节（约 19.9 MiB，890 个文件，以官方打包器输出为准），内容为 `assets/`、`lib/`、`sdk/`、`skills/`、`ui/` 与根部的 `index.js` / `LICENSE` / `manifest.json` / `package.json`，不含 `node_modules` 与 `.git`。历史版本记录：v1.3.0 记为 21 MB 量级，v1.2.2 及以前约 100 MB 量级。

---

## 常见问题

**Q：Agent 写完提示「写入被拒绝：当前是 rev N，你基于 rev M 修改」。**
有人（多半是你）在 Agent 读完之后又改了画板。Agent 会重新读一遍再改。这是设计内的行为。

**Q：Agent 画图会覆盖我现有的画吗？**
`board_draw_mermaid` 默认**新建一个文件**，不动你已有的画板；只有你明确点名（「改一下 xx」「加到 xx 里」）它才写进那块板。所以「再画一张」永远是安全的。想让新图接在同一张下面，说「加到 xx 里」即可。

**Q：Mermaid 画图提示「等不到回应」/ 返回了预览卡和 `taskId`。**
Mermaid 的排版要在真实浏览器里做。有打开的白板页面时会直接返回结果；没有页面时工具会返回预览卡 + `taskId`，用 `board_task_status({ taskId, waitMs? })` 等结果，不要重发 `board_draw_mermaid`。任务过期或宿主重启后先 `board_get` 回读，确认是否已写入。

**Q：`board_render` 返回了预览卡和 `taskId`。**
当时没有可用的执行页面，工具已改为把渲染交给即将打开的预览卡。用 `board_task_status({ taskId, waitMs?, cardInstanceId? })` 等结果；`cardInstanceId` 只传宿主明确给出的值。

**Q：`board_render` 报「无法读取画板「X」」，可这块板明明在。**
它只读得到**页面持有**的画板，而白板页面只持有它当前打开的那一块。直接让 Agent 对目标板重试 `board_render` 即可：没有页面时工具会返回带 `?board=` 的预览卡 + `taskId`，已有 pending 按 `taskId` 用 `board_task_status` 查结果——**预览卡能读任意板，不需要预先 `board_share` 或切过去**。

**Q：Agent 说「结构完好」，可图就是难看。**
`board_check` 查的是数据层面的事实：箭头有没有真的吸在框上、标签有没有真的绑在容器里、绑定有没有指向不存在的元素。它数不出「挤」和「被裁」。让 Agent 跑一次 `board_render` 看图。

**Q：我画的东西被 Agent 覆盖了。**
`board_write` 是全量替换，所以它必须先 `board_get`。内置 skill 把「先读再写」写成硬约定、`board_write` 也会自带结构自检，但服务端没有「保留未知元素」的兜底。重要内容建议先导出留一份。

**Q：白板卡片一片空白 / 白屏。**
先看卡片标题和 `window.__boardDiag`——页面起不来时会把原因写在那里。常见原因是装的是不完整的包（`ui/` 产物或字体缺失），或宿主版本低于清单声明的 `minAppVersion`。

**Q：改了代码但没生效。**
宿主没有热重载。必须 reload App 并重新打开卡片页面。插件健康和工具通道通不通是两件事：改完插件文件后别连着重试调用，先看日志确认重启，再用别的 App 探一次通道。

**Q：关闭页面前没保存的修改怎么办？**
编辑时会将含图片的草稿写入本机 IndexedDB，保存成功后清理当前窗口的备份；重开同一画板时可恢复草稿，再选择保留本地或磁盘版本。恢复只复制快照，不删除其他窗口的备份。浏览器存储不可用或写入失败会提示；强制退出前尚未完成的事务无法保证保留。

**Q：聊天里那张白板卡能编辑吗？**
不能。那是 `board_share` 投出来的只读预览（编辑外壳已隐藏，只保留缩放）。要改请回到白板。



**Q：支持几个人同时画一张板吗？**
当前是单机单人模型：画板数据在本机范围，Agent 与你共享同一块板的读写，但没有多人光标与实时同步协议。

**Q：手机上怎么给画板排序？**
长按行再拖。面板是竖向滚动的列表，手指落下就移动在触屏上只能表示滚动，所以触屏走长按起拖（350ms），鼠标则是整行 5px 阈值拖动。

**Q：以前插入的图片重新打开后丢了，能恢复吗？**
新版会将图片数据写入画板的 `files` 映射。旧版已保存为空映射的图片无法从画板文件恢复，需要重新插入原图。缺失图片资源时导出会明确提示。

**Q：能一次画多少？**
图片以 data URL 嵌入画板文件，文件大小会随图片增加；大图会增加保存、加载和导出的时间。建议压缩原图并按话题拆成多块画板（`board_create`），单张图 20–40 个图元最好读。实际请求大小还受宿主 HTTP 通道限制。

---

## 开发

### 目录结构

```
<仓库根>（= 插件本体，目录名必须字面等于 manifest 里的 id）
├─ README.md
├─ LICENSE                          # MIT
├─ manifest.json                    # v2 清单：id = hana-excalidraw，卡片与能力声明
├─ index.js                         # defineApp 入口：注册路由与工具
├─ board.html                       # 主画布页（必须在根目录）
├─ preview.html / sidebar.html / standalone.html
├─ lib/                             # 后端：boards 文件仓库、CAS 写入队列、11 个工具、
│                                   #       Mermaid 请求、结构检查器、渲染请求
├─ src/                             # 前端：ExcalidrawBoard.jsx、各页面入口、Mermaid/渲染桥、样式
├─ skills/excalidraw/SKILL.md       # 随包 skill
├─ assets/                          # 应用图标与卡片封面（封面由构建拷进 ui/assets/）
├─ package.json / package-lock.json / vite.config.mjs
├─ fetch-hana-sdk.mjs                # preinstall：从本机 HanaAgent 取 SDK tgz 到 sdk/，并平铺解出 sdk/app-contract/
├─ ui/                              # 构建产物（npm run build 生成，不入版本库）
├─ node_modules/                    # 依赖（纯构建缓存，不入版本库，也不进打包产物）
└─ sdk/                             # HanaAgent SDK：tgz + 平铺解出的 dist（不入版本库，见 .gitignore）
```

---


---

## License

本项目采用 **MIT** 许可证，完整文本见仓库根目录的 [`LICENSE`](LICENSE)，版权人 139zbc（2026）。

依赖与上游许可：

- [Excalidraw](https://github.com/excalidraw/excalidraw) —— MIT
- [Mermaid](https://github.com/mermaid-js/mermaid) —— MIT
- [HanaAgent](https://github.com/liliMozi/openhanako)  —— Apache License 2.0

---

## 致谢

- [Excalidraw](https://github.com/excalidraw/excalidraw) 及其作者，画布本身的一切
- [Mermaid](https://github.com/mermaid-js/mermaid)，让流程图不必手算坐标
- [HanaAgent](https://github.com/liliMozi/openhanako) 的 v2 App SDK 与宿主机制
