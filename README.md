# 白板 · Excalidraw for HanaAgent

把 [Excalidraw](https://excalidraw.com) 搬进 HanaAgent，让你和 Agent 共用同一块画板。

- 仓库：<https://github.com/139zbc/HanaAgent-plugins-HanaExcalidraw>
- 宿主项目 HanaAgent：<https://github.com/liliMozi/openhanako>
- App id `hana-excalidraw` ｜ 版本 `1.5.5` ｜ 最低宿主版本 `0.1028.0` ｜ Manifest `manifestVersion: 2`

安装包见仓库 [Releases](<https://github.com/139zbc/HanaAgent-plugins-HanaExcalidraw/releases>)。

AI 画图的老问题是画完就断：图在对话框里，改不了、存不住、也传不到你正在写的那份文档里。这个插件的立场是——**画板归你，Agent 只是个手比你快的同桌**。

它在 HanaAgent 里装了一块真正的 Excalidraw 画布，三件事因此成立：

1. **你画的就是文件。** 每块画板是磁盘上一个标准的 `.excalidraw` 文件，可以拷出来用 Excalidraw 本体打开，也可以把别的 `.excalidraw` 拷进来。
2. **两边同时画不打架。** 你落笔时 Agent 正在写的图不会被清空，Agent 改图时你的手绘也保住——后端按元素 `id` 合并，同 id 的元素保留笔迹随机种子、图层顺序和箭头绑定，所以 Agent 动过的框看起来仍像同一支笔画出来的。
3. **Agent 画完会自己看一眼。** 它能结构自检（箭头有没有真的吸在框上、标签有没有真的绑在容器里），也能把画板渲染成 PNG 读回来看，于是「挤不挤、文字有没有被裁」这类问题在交给你之前就被发现了。

一句话验收：**你说「画个用户注册流程图」，画板上出现这张图；你接着在上面手绘；再说「把审批那步挪到登录之后」，图真的动了，而你画的东西还在。**

| 对话里的预览卡片 | 白板主界面 |
| --- | --- |
| ![对话里的白板预览卡片，卡片底部可定位本次改动、查看全图、缩放](docs/screenshots/preview-card.png) | ![白板主界面，左侧管理画板，中间是 Excalidraw 画布](docs/screenshots/board.png) |

## 工具

共 12 个工具，名称与参数以 `lib/tools.js` 和 `lib/patchProtocol.js` 为准，分三组。

**画板与文件**

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `board_list` | 无 | 列出所有画板（id、rev、图元数、类型统计、最后修改者与时间），只读，不返回图元内容 |
| `board_create` | `title`（必填） | 新建空白画板，返回 `boardId` |
| `board_rename` | `boardId`、`title`（必填） | 改显示名，不动图元 |
| `board_delete` | `boardId`（必填） | 删除任意画板（包括 `main`），删除前先用 `board_list` 确认，删掉无法恢复 |

**读写**

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `board_get` | `boardId`、可选 `ids`、可选 `query` 或 `scope` | `ids`、`query`、`scope` 互斥。分页查询传首屏 `query.expectedRev`，版本变化从第一页重查。`scope:{kind:"group"或"frame",id}` 读取成员、范围及阻断原因，仅用于整体移动。读整板或指定图元及 `rev`。局部读取返回 `readToken`，禁止将局部列表用于全量写入。`query` 按文字或类型查找目标（`types` 为非空字符串数组），只回摘要（`id`、`t`、`text`、位置尺寸、`total`、`nextOffset`），不带 `readToken`：它是候选列表，改前仍要按 `ids` 读一次 |
| `board_patch` | 必填 `boardId`、`baseRev`、`ops` | 按序提交 add、update、remove、move、resize、reorder、bind。另支持独立的 `translate`：先 `board_get(scope)`，再以 `{op:"translate",scope:{kind:"group",id:"g"},dx:240,dy:0}` 单独预演，确认范围后用同一版本和预演凭据提交。位移是相对值，结果不明先回读，不能盲目重发。`dryRun` 预演后带回 `previewToken`。默认严格校验，只有局部读取后的 update 可用 `mergeMode: "safe"` 和 `readToken` 申请无冲突合并。`showPreview: true` 时，成功落盘且确有变化会附一张只读预览卡，卡上可定位本次改动。`update` 的 `set.label` 传 `null` 清除绑定标签，`clean: false` 保持原有手绘程度。提交成功后预演凭证即失效 |
| `board_write` | `elements`（必填）、`baseRev`（必填）、`boardId`、`appState` | 写完整图元列表（全量替换，不是增量补丁）；`elements` 可传数组或其 JSON 文本。写完自带一次结构自检 |
| `board_draw_mermaid` | `mermaid`（必填）、`title`、`boardId`、`mode` | 用 Mermaid 画流程图 / 时序图 / 类图 / 状态图 / ER 图 / 甘特图 / 思维导图 / 饼图 / 时间轴。前五类（含 flowchart 的 subgraph）转成可逐个编辑的原生图元；后四类走嵌入 SVG 图片，`files` 可保存 / 导出，但只能整体移动 / 缩放 / 替换（原生解析失败也可能降级，结果带 `details.fallback: "image"`）。省略 `boardId` 默认新建画板，不传 `mode` 为 `append`（另有 `replace`，仅传了 `boardId` 时有效）。有执行页面时直接返回结果；无页面时返回预览卡 + `taskId` |

**自检与预览**

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `board_check` | `boardId` | 纯静态结构检查：箭头两端是否真的绑定、标签是否真的绑在容器里、绑定有没有指向不存在的元素、`points` 首点是否合法。不需要打开卡片，也不花钱 |
| `board_render` | `boardId` | 把画板渲染成 PNG 并返回文件路径，Agent 读回来看图。省略 `boardId` 取白板当前打开的那张（找不到时用默认画板），指定别的板直接传 id。页面持有该板时取实时画布（`live`），否则读保存的文件（`disk`），来源会在结果里说明。有执行页面时直接返回结果；无页面时返回预览卡 + `taskId` |
| `board_share` | `boardId`、`note` | 创建只读预览卡并返回 `taskId`；卡片路由带 `?board=` 自动展示。没有有效参数时看这张卡的绑定记忆（新卡分享时由后端在 app 数据目录记独立绑定，卡内选择按 `pc` 与实例别名隔离记录）；没有稳定卡身份不猜画板，仍无绑定需在卡内选板。记忆只是选板，不等于保存画板场景。预览卡可接任务，不改用户活动画板。卡片标识已被其他记录占用时不附卡，回执带 `reason: "card-conflict"`，重新调用会换新标识 |
| `board_task_status` | `taskId`（必填）、`waitMs`、`cardInstanceId` | 查 / 等页面任务的结果。`waitMs` 取 0–10000，默认 1500；按工具 / 宿主明确返回的 `cardInstanceId` 配对，不猜；未完成不要重发写入，过期或重启后先回读画板 |

几个读写约定：

- **省略 `boardId`。** 读写工具（`board_get`、`board_write`、`board_check`、`board_share` 等）省略 `boardId` 时，仅当只有一张画板才自动选中；多张时需明确指定，空列表时先 `board_create`。写入不会隐式创建画板。`board_render` 省略 `boardId` 时会取当前打开的画板；`board_draw_mermaid` 省略 `boardId` 默认新建文件。
- **先读再写。** `board_write` 是全量替换，必须先 `board_get` 取回现有 elements 再改，`baseRev` 传 `board_get` 返回的 `rev`。版本过期会被拒绝并返回当前版本，重读后再改；只有用户明确确认强制覆盖时才显式传 `null`。
- **页面任务。** `board_render` / `board_draw_mermaid` / `board_share` 的任务由卡片页面执行。有执行页面时工具直接返回结果；没有页面时（含冷启动）工具自己返回一张预览卡和 `taskId`，卡片加载后自动领取并执行，无需手动开卡，也不要重复提交。用 `board_task_status` 查结果；任务未完成前不要重发写入类调用；任务只在后端内存里，过期或后端重启后先 `board_get` 回读画板，再决定是否重发。

### 元素格式

工具读写的是**紧凑格式**，不是 Excalidraw 完整 JSON（完整格式每个元素近 30 个字段，一半是配色和元数据）。后端补全 seed、版本号和颜色默认值。`board_get` 也可能带回 `image` / `freedraw` / `frame` 等工具不能新建的图元，回写时原样带上它们的 `id` 与字段。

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
| `head` / `startHead` | `arrow` / `line` 两端箭头头部。`head` 默认 `arrow`，`"none"` 为无箭头；基数箭头（ER 图）可取 `cardinality_one` / `cardinality_many` / `cardinality_one_or_many` / `cardinality_exactly_one` / `cardinality_zero_or_one` / `cardinality_zero_or_many`，别名 `crowfoot_one` / `crowfoot_many` / `crowfoot_one_or_many` 自动改写；其他：`bar` / `circle` / `circle_outline` / `triangle` / `triangle_outline` / `diamond` / `diamond_outline` |
| `lp` | 仅带 `label` 的 `arrow` / `line`：标签在整条路径上的位置，按弧长归一化，`0` 起点、`0.5` 中间、`1` 终点；不写则居中 |
| `bh` | 仅 `stickynote`：便签基准高度 `baseHeight`（内容变多时高度在其上增长）；新建默认等于 `h`，回写时沿用 `board_get` 给的值 |
| `dash` | `"dashed"` = 返回 / 异步 / 回环，`"dotted"` = 弱依赖 |
| `op` / `clean` | 透明度 0–100 / 干净直线（技术图建议默认加） |

`stickynote` 是 Excalidraw 原生便签：始终实底（默认 `#ffdf6b`）、描边 `#1e1e1e`、最小 75×75，靠 `label` 写内容。`board_get` 中的箭头绑定是 v2 锚点（`fixedPoint` + `mode`）；紧凑格式仍用 `from` / `to` 表达，`focus` / `gap` 锚点原样保留交给内核迁移。独立 `text` 元素的内容写在 `text` 字段，不要用 `label`。后端会拒绝重复 id、首点不为 `[0,0]` 的连线与写错的箭头头部名。

**判断标准：这个词会跟着图形动吗？会就用 `label`，不会才用独立 `text`。** 分支上的「是」写成独立文字看起来对，但它只是一串坐标——你一拖框，它就留在原地对着一条已经跑掉的线。

### 局部编辑协议

- 读取凭证（`readToken`）和预演凭证（`previewToken`）分开保留：每张画板各最多 8 个，当前实例合计最多 128 个，5 分钟过期。预演凭证只能使用一次，成功提交后即失效；写入失败时凭证保留，可以重新提交。请求超时先回读，不要重复提交。
- `update` 的 `set.label` 传 `null` 清除绑定标签，不能同时设置标签样式（`lfs` / `lff` / `lc` / `lp`）。`clean` 传 `false` 保持原有手绘程度。
- 失败回执保留 `code` 和从零计数的 `opIndex`，并给出稳定的 `reason`；有具体操作位置时另给从一计数的 `opNumber`。
- 页面读取画板时同时携带 `knownRev` 和已接受的文件标记 `knownStamp`；首次加载传空 `knownStamp` 取回当前标记。标记不一致时后端回传完整画板，每个窗口各自发现同版本改写。
- 工具参数必须是 JSON 对象。无法解析的参数返回 `INVALID_ARGUMENT`，不会退回默认画板或新建画板。意外失败返回 `TOOL_FAILED`，只提示先回读核对，不回传内部路径。

## 技能

随包自带一份 skill：`skills/excalidraw/SKILL.md`（`name: excalidraw`），安装后自动注册，无需额外配置。

- **触发时机**：用户要求画流程图、架构图、时序图、思维导图、泳道图；或要求改图（「把图里 X 挪到 Y 之后」「给这个图加一个节点」）；或需要解释三个以上互相交互的部件。
- **内容要点**：
  - 先读再写：任何修改都从 `board_get` 开始，局部操作用 `board_patch`，整板写入用 `board_write`，均沿用原 id 和读到的版本；冲突不覆盖，重读再改。
  - 七种可新建图元：`rectangle` `ellipse` `diamond` `stickynote` `arrow` `line` `text`；`image` / `freedraw` / `frame` 等不能新建，回写时原样带上。
  - 优先 Mermaid：结构化图用 `board_draw_mermaid`，只有两三个元素的小图才手写坐标；排版结果不是保证，要按「自检闭环」验收，甘特图、思维导图、饼图、时间轴及解析失败会降为嵌入 SVG 图片。
  - 语义配色与字号：配色按用途固定（入口 / 数据 / 判断 / 错误 / 外部服务 / 处理 / 起点 / 分组），遵循 60-30-10；字号层级 28 / 24 / 20 / 16 / 14；尺寸与间距、连线语义（实线主流程、虚线返回 / 异步）、图式选择（扇出、汇聚、树、环、流水线）。
  - 画完自检：`board_check` 查结构，`board_render` 看排版，不满意再改。
- 规则放在 skill 而不是只塞进工具签名，是因为模型对 skill 的遵循度高于工具描述。

## 权限

清单 `manifest.json` 声明四项能力，安装或重载时宿主会请求确认：

| 能力 | 用途 | 不授权会怎样 |
| --- | --- | --- |
| `app/tools.expose-to-model` | 让模型能看到并调用以上 12 个工具 | Agent 完全无法读写画板，只剩手动画布 |
| `app/resources.write` | 导出时由宿主弹窗让你选保存位置 | 导出只能退回写入应用目录 |
| `app/process.spawn` | 侧栏条目菜单「打开文件所在位置」调用系统文件管理器（`explorer.exe` / `open` / `xdg-open`）打开画板所在目录 | 菜单提示没能打开，并给出画板文件路径与链接 |
| `app/agents.read` | 读取 Agent 显示名称用于画板署名 | 未授权显示 AI |

四项都在设置的「安全」页「应用能力」面板里，一应用一行，默认关闭，需要手动打开。少任何一项，对应功能会被宿主拒绝或降级，不会假装成功。

## 在 HanaAgent 里启用

1. 在 App Manager 里安装（导入安装包或指向本目录），通过审核后确认实际安装结果与权限清单。
2. 打开设置 →「安全」→「应用能力」，为 `hana-excalidraw` 打开四项能力：`app/tools.expose-to-model`、`app/resources.write`、`app/process.spawn`、`app/agents.read`。
3. 在目标 Agent 的启用列表里勾选本 App；不勾选时该 Agent 不加载这 12 个工具。
4. 需要刷新界面或改过插件文件后，通过 App Manager 显式重载，并重新打开卡片页面（宿主没有热重载）。

### 安装与构建

**方式 A：装打包好的包。** 包在仓库的 [Releases](<https://github.com/139zbc/HanaAgent-plugins-HanaExcalidraw/releases>) 里，文件命名规则：

```
app-hana-excalidraw-<version>.zip        应用包
app-hana-excalidraw-<version>.entry.json 宿主安装用的扩展索引条目
```

下载后 1. 在 HanaAgent 的扩展 / 应用管理里导入这个包；2. 确认权限弹窗（见上一章）；3. 按需 reload。

**方式 B：从源码构建。**

```bash
git clone https://github.com/139zbc/HanaAgent-plugins-HanaExcalidraw.git
cd HanaAgent-plugins-HanaExcalidraw          # 仓库根就是插件本体：目录名必须字面等于 app id
npm install
npm run build        # Vite 构建，产物输出到 ui/
npm run validate     # 官方静态校验
```

- `@hana/app-sdk` 与 `@hana/plugin-sdk` 由 HanaAgent 发行版以 `.tgz` 携带（`<HANA_HOME>/skills/hana-app-creator/assets/sdk/`）。`package.json` 用 `file:./sdk/…` 引用它们，而 `sdk/` 不入库；`npm install` 会先跑 `preinstall`（`fetch-hana-sdk.mjs`）把这两个 tgz 从**你本机的 HanaAgent** 取到 `sdk/`，并把 `hana-app-sdk.tgz` 里的 `package/dist/*` 平铺解到 `sdk/`。前提只有一个：装了 HanaAgent。HanaAgent 装在非常规位置时用 `HANA_HOME=/path/to/.hanako npm install`，或手动执行 `npm run sdk:fetch`。
- 也可以用 `npm ci`：已独立对官方源验证通过，但要求本机 `sdk/` 里的两个 `.tgz`（当前为 `@hana/app-sdk` 1.6.83-beta、`@hana/plugin-sdk` 0.0.0）与 `package-lock.json` 记录的版本和完整性哈希一致，不一致会直接失败。
- 构建产物必须落在 `ui/`，宿主从 `/api/apps/hana-excalidraw/ui` 这个静态基址加载资源。
- 验证与打包脚本（`verify-release.mjs`、`pack-runtime-150.mjs`）在仓库之外的 `tests/` 目录，不随仓库和安装包发布。发布前先运行 `verify-release.mjs` 构建并验证，再由 `pack-runtime-150.mjs` 生成运行目录并打包。运行入口为 `index.js`，SDK 从 `./sdk/app-contract/server-client.js` 起解析。入包的后端与 SDK 文件由 `index.js` 的真实导入关系算出，暂存时逐个核对哈希、依赖和工具注册。常规开发无需打包或安装。
- 入口 html（`board.html` / `preview.html` / `sidebar.html` / `standalone.html`）必须放在**插件根目录**，不能进子目录，否则 manifest 里的 `route` 会指空。`standalone.html` 没有清单声明指向它：白板是 `realization: "page"` 的整页主卡，宿主规定拆窗只适用于普通卡；文件与构建入口保留备用。
- 校验脚本走宿主 app 工具链（`%HANA_APP_TOOLS_ROOT%\scripts\validate-app.mjs`）。

安装位置：

```
<HANA_HOME>/apps/hana-excalidraw/   # 宿主从这里加载，目录名必须 == manifest 里的 id
```

### 兼容性与依赖

| 项 | 版本 / 说明 |
| --- | --- |
| 宿主 HanaAgent | `minAppVersion: 0.1028.0` |
| Manifest | `manifestVersion: 2`（v2 App） |
| Hana App SDK | `@hana/app-sdk` 1.6.83-beta / `@hana/plugin-sdk` 0.0.0（均 Apache-2.0），不在 npm 上，随 HanaAgent 发行版以 `.tgz` 提供 |
| Excalidraw | `@excalidraw/excalidraw` 精确锁定 `0.18.0-6917251`（MIT，ESM；候选构建） |
| Mermaid | 每种图一个懒加载分块，不进首屏 |
| React | `react` / `react-dom` `19.2.0`（Excalidraw 的 peer 范围 17/18/19） |
| 构建 | Vite `^7` + `@vitejs/plugin-react` `^5`（仅构建期） |
| Node | v26.12.1（当前开发验证环境） |
| 平台 | 开发与验证都在 Windows 11 上完成，macOS / Linux 未实测 |

- **离线可用（但内核会探测外部字体地址）。** 卡片页面没有外网权限；字体（9 个族、234 个子集文件）与其他静态资源全部自托管，字体源为 `node_modules/@excalidraw/excalidraw/dist/prod/fonts`，构建原样拷到 `ui/assets/fonts/`；入口页把 `EXCALIDRAW_ASSET_PATH` 设为 `./assets/`，内核在其下拼 `fonts/<族>/<文件>.woff2`。内核为未内置 / 未使用字体仍会探测 `https://esm.sh/...` 等外部地址；实测这些探测会被拦截（零字节），已使用字体全部本地加载。不要理解为运行期完全不发起外部请求。
- **`node_modules` 不随包携带**，安装时不执行 `npm install`；运行期只依赖 App 自带的 `sdk/`。
- **内核版本影响画板可读性。** Excalidraw `0.18.1` 及更早的内核读本应用保存的画板会丢弃便签、导致便签标签脱离、绑定到便签的箭头断开，**不能声称无损回退**；更换内核前后分别备份 `boards/`。
- `lib/render.js`、`lib/mermaid.js` 只供存储握手的兼容回归使用，不进入运行包。生产工具通过 `boardTasks.js` 使用任务队列，`mermaidSource.js` 仅处理输入校验和标题。

### 预览记录维护

历史卡片可能在几个月后重新打开。只读盘点脚本 `preview-audit-155.mjs` 同样在仓库之外的 `tests/` 目录，运行 `node tests/preview-audit-155.mjs "<白板数据目录>"`，输出绑定、别名、定位、暂存和无法识别记录的计数。外部文件可能只有旁路身份，未匹配到明确画板 ID 的记录仅供核对，不能据此删除。正常写入只清理能确认归属的本次临时文件。

## 功能介绍

### 画布

| 能力 | 说明 |
| --- | --- |
| 整页画布 | 以整页卡片呈现，左侧导航有固定入口，左侧功能面板管理画板 |
| 局部编辑 | Agent 可增删、修改、移动、缩放、排序和改绑图元，按一批一次提交；修改前可预演并核对范围，修改后可在预览卡上定位改动 |
| 原生手绘 | Excalidraw `0.18.0-6917251` 的全部手绘能力：选择、箭头、图形、文本、自由绘制、便签、素材库、缩放、撤销重做 |
| 画板管理 | 左侧功能面板：新建、重命名、拖拽排序、删除（鼠标拖整行，触屏长按起拖） |
| 图片 | 支持画布插图、粘贴与拖入；图片数据随画板保存，预览、PNG / SVG 导出和 Agent 渲染使用同一份资源 |
| 自动保存 | 停止操作约 1.2 秒后落盘，刷新 / 重开 / 重启都还在 |
| 自动取景 | 打开或切换画板时自动把图框进视野；缩放和滚动位置不落盘，不会让内容「跑掉」 |
| 空转不写盘 | 视图变化、重复保存同一份内容都不写文件、不涨版本号（按内容指纹判定） |
| 导出 | 走 `exportScene` 导出 PNG / SVG（内嵌场景，可重新作为图元打开）；大图 PNG 由内核分块栅格化，子集化 / PNG / 缩略图由各自独立的 Worker 分包完成，取不到 Worker 时回退主线程且导出结果一致。保存位置由宿主弹窗让你选；取消、重名冲突、浏览器接管下载会分别提示 |
| 主题跟随 | 画布明暗跟随宿主应用主题；你手动挑的画布底色会被保留，不被主题覆盖 |
| 可移植 | 一板一文件：`<App 数据目录>/boards/<id>.excalidraw`，标准 Excalidraw 格式（`version: 2`）+ 一个宿主自己的 `hana` 元数据键（Excalidraw 忽略未知键，文件照常能打开） |

### 1. 打开画板

左侧导航点进「白板」。打开上次使用且仍存在的画板，否则打开列表第一张；没有画板时显示新建入口。在空白处随手画两笔，等一两秒，看左侧面板的 `rev` 数字往上跳——那就是落盘了。

如果列表显示「暂不可用」，请先解除文件占用或检查读取权限，再点「重新读取」。暂不可用的画板可能显示上一次读取的摘要。重新读取会再试一次。同一 ID 对应的内容有差异时，应用会保留已有记录，避免覆盖当前画板。

同一画板对应多个文件（副本或硬链接）时，列表会给出提示，读取、定位和修改都会被拒绝，解除多余的文件名后恢复。外部画板身份账本读不出来或尚未保存时，列表同样给出提示，下次访问会重试。

如果改名未完成且提示保留文件，请先备份提示中的两个文件，再核对内容。应用会尝试将相关文件名和失败原因记录到应用数据目录的 `rename-recovery/`。在确认内容之前请保留两份文件。

### 2. 让 Agent 画图

在对话里直接说人话：

| 你说 | 会发生什么 |
| --- | --- |
| 「用 Mermaid 画个用户注册流程图」 | Agent 新建一个画板文件，把 Mermaid 文本转成原生图元写进去，箭头绑定到各个形状（甘特图、思维导图、饼图、时间轴会是一张嵌入图片） |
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

Agent 用的就是上面这些工具。先读：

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

元素字段见[元素格式](#元素格式)。

### 4. 导出

功能面板底部两个按钮：导出 PNG / SVG。两者都走 `exportScene` 并内嵌场景（PNG 的 `tEXt` 块 / SVG 注释），重新打开仍是可编辑图元；大图 PNG 超过单画布边长上限时由内核分块（tile）栅格化，分块与字体子集在独立的 Worker 分包里运行，Worker 不可用时回退主线程，导出字节不变。导出固定 1× 缩放并显式指定背景，避免高分屏改变输出尺寸。宿主会弹保存对话框让你选位置；宿主无法弹框时会退回写入应用目录，并在提示里说明。

### Mermaid 画图

流程图、时序图这类有固定结构的图，写 Mermaid 通常比让模型手算坐标整齐：Mermaid 自己排版，间距和连线走向不用模型算。但结果只是起点，不保证所有语法和布局完美，要按后面「自检闭环」跑 `board_check` / `board_render` 验收，不满意就改 Mermaid 文本重转。

```
flowchart TD
  A[开始] --> B{格式正确?}
  B -->|是| C[输入验证码]
  B -->|否| D[格式错误]
```

三个行为上的约定：

- **默认新建一个画板文件，不动你已有的任何文件。** 只有你明确点名（「改一下 xx」「加到 xx 里」）时才会写进那个已有画板。
- **转换分两条路径。** `flowchart`（含 `subgraph`）、`sequence`、`class`、`ER`、`state` 走原生转换，得到可选中、可绑定的普通图元；`gantt`、`mindmap`、`pie`、`timeline` 走嵌入 SVG 图片，原生解析失败也可能降级成图片。图片保留 `files`，能随画板保存和导出，但不能按框 / 箭头逐个编辑，只能整体移动 / 缩放 / 替换；工具结果的 `details.fallback: "image"` 会标出这种情况。
- 转换由页面完成（排版需要真实浏览器）：有可执行页面时直接返回结果；没有页面时工具返回预览卡 + `taskId`，卡片加载后自动领取并执行，无需预先开卡或重复提交。已有 pending 按 `taskId` 用 `board_task_status` 查结果，不猜配对、不重发写入。

### 自检闭环

Agent 画的时候是看不见图的。两个工具把这件事补上：

```
board_draw_mermaid  →  board_check（便宜：结构对不对）  →  board_render（贵：好不好看）
```

`board_render` 的栅格化必须由页面完成（后端没有画布）。有执行页面时工具直接返回结果；没有页面时工具自己返回预览卡 + `taskId`，卡片加载后自动执行，用 `board_task_status` 等结果。任何加载了内核的页面都能渲染任意画板：白板页对当前打开的那张取实时画布，对其他板从磁盘读取；预览卡始终读磁盘。预览卡有 `?board=` 即自动展示（仅展示指定，非授权）；没有有效参数时看这张卡的绑定记忆（新卡分享由后端在 app 数据目录记独立绑定，卡内选择按 `pc` 与实例别名隔离记录）；没有稳定卡身份不猜画板，仍无绑定时需在卡片里选板。记住的只是选板，不是画板场景保存。

### 并发与一致性

- `board_write` 必须传 `baseRev`，正常写入使用 `board_get` 返回的 `rev`。版本过期会被拒绝并返回当前版本。只有用户明确确认强制覆盖时，才可显式传 `null` 跳过版本检查。
- 冲突不自动合并。Agent 被拒后会重新读一次再改；你的手绘不会被合并逻辑搅乱。
- 后端进程是画板内容的唯一写者，页面和工具走同一条写入路径。
- 页面任务（渲染 / Mermaid / 预览卡）按 `taskId` 与 `cardInstanceId` 唯一配对，一个结果只领取一次；未配对时不按「最新任务」或「最后一次分享」猜测。
- 任务表在内存：最多 64 条、10 分钟过期，45 s 租约，页面每 15 s 兜底轮询，同板任务优先；重复上报幂等。
- 外部文档带来的重复 ID 会被拒绝；回写保留原有图元图层顺序。
- 画板、账本和预览记录先写入同目录暂存文件，核对文件身份后再替换。同一目标文件的替换按进程内队列依次执行，其他文件可并行。磁盘同步失败或暂存文件被替换都会中止发布并保留原件。
- 排序写入中途失败时尝试恢复先前顺序，并保留期间已保存的新内容。这不等于崩溃级事务，多进程同时写同一目录不在保护范围内。

### 运行前提

`board_draw_mermaid` 与 `board_render` 的排版和栅格化必须由真实浏览器完成，所以这两步由页面执行，但**不要求你事先打开页面**：

- 有可执行页面（白板卡片或聊天里的只读预览卡）时，工具直接返回结果。
- 没有页面时（含冷启动），工具自己返回一张带 `?board=` 的预览卡和 `taskId`，预览卡加载后自动领取并执行，无需手动开卡或重复提交。用 `board_task_status({ taskId, waitMs?, cardInstanceId? })` 取结果（`cardInstanceId` 只传工具 / 宿主明确给出的那个，不猜）。
- 页面能读哪些板：白板页对当前打开的那张取实时画布（`live`），对其他板从磁盘读取（`disk`）；预览卡始终读磁盘。所以渲染别的板直接传 id 即可，不需要先 `board_share`，也不需要切过去。

其余工具（读写、列表、删除、结构自检、任务状态）纯后端，随时可用。

### 常见问题

**Q：Agent 写完提示「写入被拒绝：当前是 rev N，你基于 rev M 修改」。**
有人（多半是你）在 Agent 读完之后又改了画板。Agent 会重新读一遍再改。这是设计内的行为。

**Q：Agent 画图会覆盖我现有的画吗？**
`board_draw_mermaid` 默认**新建一个文件**，不动你已有的画板；只有你明确点名（「改一下 xx」「加到 xx 里」）它才写进那块板。所以「再画一张」永远是安全的。想让新图接在同一张下面，说「加到 xx 里」即可。

**Q：Mermaid 画图返回了预览卡和 `taskId`。**
当时没有可执行的页面。Mermaid 的排版要在真实浏览器里做，工具已把转换排成任务交给即将加载的预览卡，卡片加载后自动执行，无需重复提交。用 `board_task_status({ taskId, waitMs? })` 等结果，不要重发 `board_draw_mermaid`。任务过期或宿主重启后先 `board_get` 回读，确认是否已写入。

**Q：`board_render` 返回了预览卡和 `taskId`。**
同上：没有可执行页面，渲染交给即将加载的预览卡。用 `board_task_status({ taskId, waitMs?, cardInstanceId? })` 等结果；`cardInstanceId` 只传宿主明确给出的值。

**Q：`board_render` 报「无法读取画板「X」」。**
这是页面读取画板失败（画板不存在或读取出错），不是页面只持有当前那一块。让 Agent 对目标板重试 `board_render` 即可：没有页面时工具会返回带 `?board=` 的预览卡 + `taskId`，已有 pending 按 `taskId` 用 `board_task_status` 查结果。**任何页面都能读任意板，不需要预先 `board_share` 或切过去**。

**Q：Agent 说「结构完好」，可图就是难看。**
`board_check` 查的是数据层面的事实：箭头有没有真的吸在框上、标签有没有真的绑在容器里、绑定有没有指向不存在的元素。它数不出「挤」和「被裁」。让 Agent 跑一次 `board_render` 看图。

**Q：我画的东西被 Agent 覆盖了。**
`board_write` 是全量替换，所以它必须先 `board_get`。内置 skill 把「先读再写」写成硬约定、`board_write` 也会自带结构自检，但服务端没有「保留未知元素」的兜底。重要内容建议先导出留一份。

**Q：白板卡片一片空白 / 白屏。**
先看页面上的启动诊断和 `window.__boardDiag`——页面起不来时会把原因写在那里，包括脚本是否加载、是否挂载、被拦截的资源和运行时报错。侧栏没有启动画面，诊断输出到控制台。常见原因是装的是不完整的包（`ui/` 产物或字体缺失），或宿主版本低于清单声明的 `minAppVersion`。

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

**Q：插入的图片重新打开后丢了，能恢复吗？**
图片数据保存在画板文件的 `files` 映射里。`files` 为空或缺少对应资源的画板无法从文件恢复图片，需要重新插入原图。缺失图片资源时导出会明确提示。

**Q：能一次画多少？**
图片以 data URL 嵌入画板文件，文件大小会随图片增加；大图会增加保存、加载和导出的时间。建议压缩原图并按话题拆成多块画板（`board_create`），单张图 20–40 个图元最好读。实际请求大小还受宿主 HTTP 通道限制。

## 数据与备份

```
<App 数据目录>/boards/<id>.excalidraw   # 画板内容，一板一文件
<App 数据目录>/exports/renders/        # board_render 的出图（渲染中间产物，只留最近 20 个）
<App 数据目录>/exports/                # 用户导出的回退位置，永不清理
<App 数据目录>/board-external-identities.json  # 外部文档安全 ID 映射
```

- 内容走文件，不走聊天状态快照（宿主单快照上限 24 KiB，装不下一张图）。
- 宿主存储里只留信号键：当前在看哪块板、Agent 写入后的变更广播。内容与信号各走各的路，不是同一份数据的两个副本。
- **备份**：直接拷 `boards/` 目录即可。路径在 `<HANA_HOME>/app-data/hana-excalidraw/`，而 HANA_HOME 默认是 `~/.hanako`——Windows 上是 `C:\Users\<你的用户名>\.hanako\app-data\hana-excalidraw\boards\`。换机器时把整个 `app-data/hana-excalidraw` 拷过去即可（含 `board-external-identities.json`），画板是标准 `.excalidraw` 文件。
- 更换 Excalidraw 内核版本前，先单独备份一次 `boards/`。

## 目录

```
<仓库根>（= 插件本体，目录名必须字面等于 manifest 里的 id）
├─ README.md
├─ LICENSE                          # MIT
├─ manifest.json                    # v2 清单：id = hana-excalidraw，卡片与能力声明
├─ index.js                         # defineApp 入口：注册路由与工具
├─ board.html                       # 主画布页（必须在根目录）
├─ preview.html / sidebar.html / standalone.html
├─ lib/                             # 后端：画板仓库、写入队列、12 个工具、
│                                   #       任务表、外部 ID、Mermaid 输入、预览卡
├─ src/                             # 前端：ExcalidrawBoard.jsx、各页面入口、Mermaid/渲染桥、样式
├─ public/bootDiagnostics.js        # 四个页面共用的启动诊断（经典脚本，构建时原样发布）
├─ docs/screenshots/                # README 用的界面截图，不进安装包
├─ skills/excalidraw/SKILL.md       # 随包 skill
├─ assets/                          # 应用图标与卡片封面（封面由构建拷进 ui/assets/）
├─ package.json / package-lock.json / vite.config.mjs
├─ fetch-hana-sdk.mjs               # preinstall：从本机 HanaAgent 取 SDK tgz 到 sdk/，并平铺解出 sdk/app-contract/
├─ ui/                              # 构建产物（npm run build 生成，不入库，入包）
├─ node_modules/                    # 依赖（纯构建缓存，不入库，也不入包）
└─ sdk/                             # 本机开发 SDK 和归档，发布时仅选取运行依赖
```

`ui/`、`node_modules/` 和 `sdk/` 由本机构建流程准备。运行包只收录运行期用到的 SDK 文件、生产代码、许可、界面与元数据。构建脚本及开发依赖仅在源码目录使用。

## 开发期环境变量与排障

| 项 | 说明 |
| --- | --- |
| `HANA_APP_TOOLS_ROOT` | `validate` / `smoke` 脚本使用的宿主 app 工具链路径 |
| 页面自诊断 | 四个页面共用 `public/bootDiagnostics.js`：脚本加载、挂载状态、被拦截的资源、运行时错误和未处理的 Promise 拒绝都记进 `window.__boardDiag`；有启动画面的页面直接显示，侧栏输出到控制台 |

## 卸载

在 App Manager 里停用或卸载即可，不需要手动清理安装目录。

- **撤销能力**：在设置 →「安全」→「应用能力」关掉任一能力会立即生效——撤销 `app/tools.expose-to-model` 后 Agent 看不到也调不了 12 个工具；撤销 `app/agents.read` 后画板署名显示为 AI；撤销 `app/resources.write` 后导出只能退回写入应用目录；撤销 `app/process.spawn` 后侧栏「打开文件所在位置」失效，改为提示画板文件路径与链接。
- **app-data 保留**：停用或卸载不会删除 `<HANA_HOME>/app-data/hana-excalidraw/` 下的 `boards/`、`exports/` 与 `board-external-identities.json`；需要干净卸载时先备份，再手动删除该目录。

## License

本项目采用 **MIT** 许可证，完整文本见仓库根目录的 [`LICENSE`](LICENSE)，版权人 139zbc（2026）。

依赖与上游许可：

- [Excalidraw](https://github.com/excalidraw/excalidraw) —— MIT
- [Mermaid](https://github.com/mermaid-js/mermaid) —— MIT
- [HanaAgent](https://github.com/liliMozi/openhanako) —— Apache License 2.0

## 致谢

- [Excalidraw](https://github.com/excalidraw/excalidraw) 及其作者，画布本身的一切
- [Mermaid](https://github.com/mermaid-js/mermaid)，让流程图不必手算坐标
- [HanaAgent](https://github.com/liliMozi/openhanako) 的 v2 App SDK 与宿主机制
