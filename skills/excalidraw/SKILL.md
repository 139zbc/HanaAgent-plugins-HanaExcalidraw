---
name: excalidraw
description: 在 Hana 白板创建、读取、查找、编辑和预览 Excalidraw 图。用户要求绘制流程图、架构图、时序图、思维导图、泳道图，或在已有画板中改标题、移动节点、整组平移、挪动框架、调整连线、定位修改、检查或导出 PNG 时使用。也适用于用白板解释三个以上部件的交互。不因用户讨论白板插件开发、版本规划或审查技能而操作画板。
---

# Excalidraw 白板

## 选择操作路径（1.5.5）

使用 `board_list` 返回的 `id` 指定已有画板，勿将标题当作 ID。局部读取后核对 `boardId` 和 `title`。`query.types` 必须是非空字符串数组，例如 `["rectangle"]`。

白板可由用户和 Agent 同时编辑。先判断用户要查看、预演还是实际修改。只要求查找、分析或给方案时不写入。只需几行文字就能说明时不主动建板。

| 需求 | 首选路径 |
| --- | --- |
| 找现有画板、查看内容 | 用 `board_list` 核对标题与 `boardId`，再用 `board_get`。同名、指代不明时让用户选择。不要凭当前视口猜目标板 |
| 改画板名称 | 确认目标后用 `board_rename({boardId,title})`。改图中标题用局部补丁 |
| 查看整板、定位上次改动 | 整板用 `board_share`。定位用那次补丁返回的卡，普通分享不会重建定位记录 |
| 修改一个或几个节点、增删、改绑 | 按下文局部编辑，使用 `board_patch` |
| 移动整个模块、群组或框架 | 先确认真实归属，再按整体平移流程操作。视觉相邻、名称相似都不足以证明成组 |
| 新画结构图 | 优先 `board_draw_mermaid`。少量原生图元可用 `board_create({title})` 新建，读回版本后批量 `add` |
| 明确要求全量重写 | 先完整读取，使用 `board_write({boardId,baseRev,elements})`。保留未指定修改的图元和字段；读不全就停止 |

下文使用工具短名。以当前应用实际暴露的工具为准。若 `board_get` 没有 `scope` 或 `query.expectedRev`，不要使用对应新版参数。旧版翻页逐页比对首屏版本；不支持整体移动时说明限制。**禁止将查询、局部读取或范围摘要传给 `board_write`，禁止在补丁失败后自动全量覆盖。**

## 查找与局部编辑

1. `board_get` 的 `ids`、`query`、`scope` 三选一，全部省略则读整板。修改始终显式指定同一 `boardId`。已知 ID 可直接读 `ids`。
2. 查找示例 `board_get({boardId:"flow01",query:{text:"审批中",types:["rectangle"],limit:20}})`。文字与类型至少一项，同时提供取交集。文字按原文子串匹配，英文忽略大小写。绑定文字归容器，框架可按名称查。摘要可能截断，不含 `readToken`。按位置、类型和归属消歧，不明确就问。
3. 每页默认 20，最多 50。`nextOffset` 非空时把它作为下一页 `query.offset`，同时在 **query 内**传 `expectedRev`，值取首屏 `rev`。例如首屏返回 `rev:42,nextOffset:20`，下一次传 `query:{text:"审批中",types:["rectangle"],limit:20,offset:20,expectedRev:42}`。遇 `REV_CONFLICT` 丢弃全部旧页，从头查。不要混用不同版本结果。
4. 单图元编辑先 `board_get({boardId:"flow01",ids:["review"]})`，一次 1–128 个 ID。核对 `missingIds`、`elements`、`related` 及最新 `rev`。用户说“移到某节点之后”时先区分流程顺序、坐标与图层，`reorder` 只改图层。
5. 用刚读到的 `rev` 作 `baseRev`。例如 `board_patch({boardId:"flow01",baseRev:42,ops:[{op:"update",id:"review",set:{label:"待复核"}}],showPreview:true})`。批量删除、改绑、调整图层前先 `dryRun:true`，核对后带回 `previewToken`，去掉 `dryRun`，保持操作和版本一致。整批原子提交。
6. 默认严格校验。仅整批都是支持的 `update` 时，才可带同板、同基准版本的局部 `readToken` 和 `mergeMode:"safe"`。目标及关联对象都未改变才可能合并。不要强写 `baseRev:null`，不要替用户选择「用我的（覆盖）」，它会用整份本地场景覆盖其他修改。

| op | 参数及边界 |
| --- | --- |
| add | `element` 为紧凑图元。先加节点再加箭头，使用新 ID，已删除对象的 ID 也不能复用 |
| update | `id,set`。形状、便签、箭头标题改容器的 `label`；独立文字改 `text`。只传改动字段，不把整条读取结果放入 `set` |
| remove | `id` 指向待删对象，预演检查从属文字及连线。禁止清空画板 |
| move | `id,x,y` 为绝对坐标。不能用它逐个搬群组成员 |
| resize | `id,w,h` 为正尺寸，仅矩形、椭圆、菱形、便签，仍受锁定和旋转等限制 |
| reorder | `id` 和 `beforeId` 或 `afterId` 二选一。图层从底到顶，分别放在参照对象下方或上方 |
| bind | 箭头 `id`、`end` 取 `start` 或 `end`，`targetId` 取矩形、椭圆、菱形或便签 ID，`null` 表示解绑 |
| translate | 单独提交一个操作，`scope,dx,dy` 表示整组或整框的相对位移，必须先预演 |

### 整组或框架平移

以“把审批区向右移 240，申请区保持不动”为例。以下 JSON 是一条完整调用链的参数示例。实际执行须替换为当前画板、范围、版本和凭据。

1. 根据查询结果或 `board_get(ids)` 的 `related` 取得 `groupIds` 或 `frameId`。组用真实组 ID；框架用框架本体 ID。若用户只画了几个相邻图形，不能臆造组 ID。用户要移框架时不要改为只移其中一个组。
2. 调 `board_get` 检查范围。框架将 `kind` 改为 `"frame"`，后续两次调用的 `scope` 必须相同。

```json
{"boardId":"flow01","scope":{"kind":"group","id":"g-review"}}
```

检查 `canTranslate`、`blockers`、`memberCount`、`memberIds`、`bounds`、`crossingArrowIds`。`ok:true` 只说明读取成功。若被阻断或 `truncated:true`，说明原因并停止。上限 128 个直接成员，框架本体和带该归属的文字也计入。不要分批绕过上限。

3. 用范围回执的 `rev` 单独调 `board_patch` 预演。向右、向下为正，向左、向上为负。目标若是绝对位置，先根据 `bounds` 换算位移。只用严格模式，不传 `readToken`。

```json
{"boardId":"flow01","baseRev":42,"dryRun":true,"ops":[{"op":"translate","scope":{"kind":"group","id":"g-review"},"dx":240,"dy":0}]}
```

4. 核对 `translation.before`、`translation.after`、`translation.categories`、`changedIds` 和 `affectedIds`。向用户说明直接移动数量、联动对象及跨区连线，确认范围。只要求预演时到此结束。位移为零无需提交。
5. 确认后调 `board_patch`。保留原 `boardId`、`baseRev` 和原样的 `ops`，带回本次预演的 `previewToken`。需要定位时加 `showPreview:true`。

```json
{"boardId":"flow01","baseRev":42,"previewToken":"替换为本次预演凭据","ops":[{"op":"translate","scope":{"kind":"group","id":"g-review"},"dx":240,"dy":0}],"showPreview":true}
```

支持框架外单层群组及普通框架整体移动。图框相交不代表从属，框内组不能单独平移。整框移动时，归属明确的同组绑定文字随容器一起移动。图片、笔迹、内部折线仅随受支持的范围平移。范围外的普通双点箭头可随动，**不自动避障**。组内箭头绑定外部节点、跨组跨框、嵌套、锁定、肘形路由或单端随动多段线可能阻断整批操作，以预演为准。不要解锁或重建图元来绕过限制。

### 判断结果与恢复

- `dryRun:true` 未写盘；`unchanged:true` 未产生变化。正式成功后报告新 `rev`，区分直接目标 `changedIds`、实际联动 `affectedIds` 和删除项 `removedIds`，不要把数组长度相加当作独立图元总数。
- `showPreview:true` 只在实际修改成功时尝试附卡。用户点击「定位本次修改」后，卡片聚焦直接目标和绑定文字，临时高亮约 6 秒。纯删除、目标全部消失或卡片绑定不明时不定位。查看 `warnings`，**不能为补卡而重发已成功的写入**。
- `PREVIEW_REQUIRED` 先预演。`REV_CONFLICT` 或 `FILE_CHANGED` 重新读取核实，整体移动重新预演。`UNSAFE_OP` 表示该操作不能安全合并。`INVALID_ARGUMENT` 检查参数互斥，`INVALID_QUERY` 检查查询内容。用 `reason` 判断原因。操作错误的 `opIndex` 从 0 起算，向用户说明时用从 1 起算的 `opNumber`。整批错误可能没有序号。
- 要清除图形或连线的绑定标签，用 `{"op":"update","id":"a","set":{"label":null}}`。清除时勿同时设标签样式。更新时 `clean:false` 不复位手绘程度。
- 每张板最多保留 8 个读取凭证和 8 个预演凭证，合计全局上限 128 个，有效期 5 分钟。提交成功后预演凭证即失效。凭证过期、被挤出或服务重启后重新读取或预演。提交结果不明时先回读。
- 超时、断线、结果不明时回读版本、位置和成员再判断。相对位移重复执行会多移动一次，禁止盲目重发。

## 图元类型

能新建的七种：`rectangle` `ellipse` `diamond` `stickynote` `arrow` `line` `text`

不要手写 `image`、`frame`、`embeddable`、`iframe`、`freedraw` 新图元。已有图片、手绘和框架可以按上文规则随范围移动。整板重写时保留所有未指定修改的图元、ID、顺序和原字段，不能靠 ID 补回遗漏的内容。

## 元素格式（紧凑版）

下表适用于 `add.element` 与全量写入的紧凑图元。每个图元给 `id,t`；形状和便签另给 `x,y,w,h`，宽高为正；独立文字给 `x,y,text`；绑定两端的箭头可只给 `from,to` 和类型、ID。下文 JSON 示例展示图元或图元列表，局部新增时每个对象包成 `{op:"add",element:图元对象}`，先放节点再放连线。

| 字段 | 含义 |
| --- | --- |
| `id` | 唯一标识。**改已有元素时沿用原 id** |
| `t` | 类型：rectangle / ellipse / diamond / stickynote / arrow / line / text |
| `x` `y` | 形状左上角或路径原点的有限坐标。保留已有精度，无需取整 |
| `w` `h` | 宽高（便签最小 75×75，取更大的值） |
| `label` | **写在形状里的文字**。写了它，双击形状就能改字，拖动形状字也跟着走。**箭头也能写，它会长在线上**；便签写 `label` 就是便签上的字 |
| `s` | 描边色，如 `#1e40af`。便签的 `s` 同时是便签上文字的墨色（一个便签只有一种墨色） |
| `bg` | 填充色，如 `#dbeafe`。便签须用实底，补丁会拒绝 `transparent` |
| `lc` | label 文字颜色，默认 `#334155`；便签上写 `lc` 会同时改便签墨色 |
| `lfs` | label 字号。形状内默认 20，**箭头上默认 16**；便签上表示用户选的字号上限（自动适配只往下缩） |
| `text` | **仅独立 text 元素**（浮在形状外的说明、标题）。内容写在 `text` 字段，**不要用 `label`**（`label` 只给形状 / 箭头 / 便签） |
| `fs` | 独立文字字号，默认 20 |
| `ff` / `lff` | 独立文字 / 绑定标签的字体族 ID，补丁接受 1–10 的整数。未要求改字体时沿用现值 |
| `from` / `to` | 起点、终点的形状 ID。仅 `arrow` 真正绑定；`line` 只在写入时计算端点。需要跟随但不显示箭头时用 `arrow` 配 `head:"none"` |
| `pts` | `arrow/line` 的相对点列，首点 `[0,0]`。新建自由折线或只指定 `from`、`to` 其中一端时，必须给出 `x`、`y` 和至少两个点的 `pts`。修改已有箭头的绑定要用 `bind`，不能用 `update.set.pts` |
| `head` | **仅 arrow/line**：终点箭头头部。`"none"` 表示不带箭头（arrow 仍是可绑定的，看起来就是一条线）；新建 `arrow` 的终点默认有箭头，`line` 默认无箭头。旧名 `dot` 会转成 `circle`。**基数箭头**（ER 图）：`cardinality_one` `cardinality_many` `cardinality_one_or_many` `cardinality_exactly_one` `cardinality_zero_or_one` `cardinality_zero_or_many`（旧名 `crowfoot_one`/`crowfoot_many`/`crowfoot_one_or_many` 会自动改写成对应的 `cardinality_*`）。也支持 `bar` `circle` `circle_outline` `triangle` `triangle_outline` `diamond` `diamond_outline` |
| `startHead` | **仅 arrow/line**：起点箭头头部，取值同 `head`。基数箭头写在一端就用它 |
| `lp` | **仅带 `label` 的 arrow/line**：标签在整条线上的位置，按弧长归一化，`0` 起点、`0.5` 中间、`1` 终点（默认中间）。`board_get` 给的 `lp` 原样带回去即可 |
| `bh` | **仅 stickynote**：便签的基准高度 `baseHeight`（内容多了高度只会在它之上增长）。新建不写就等于 `h`；回写时沿用 `board_get` 给的值 |
| `dash` | `"dashed"` 表示返回 / 异步 / 回环 |
| `op` | 紧凑图元内为不透明度 0–100；操作对象外层的 `op` 是操作名 |
| `clean` | `true` 表示干净直线（技术图默认加这个） |

新建图元不要自行指定 `seed`、`index`、`version` 或绑定锚点。保留旧图元的稳定 ID 和未改字段。

**强烈建议用 `label` 和 `from`/`to`**，而不是给每个框配一个独立 text 再手画坐标：
- 形状的 `label` 生成的是**真绑定文字**，双击形状就能编辑，拖形状时文字不脱节；
- **箭头也可以写 `label`**（比如 `"label": "是"`），它会长在线上并跟着线走。分支上的「是」「否」必须这么写；
- `from`/`to` 生成的是**真绑定**，拖动节点时端点自动跟随，不用你重算坐标。**但只有 `arrow` 会真的绑定**：`line` 在 Excalidraw 里不绑定，写 from/to 只是让写入时把两端位置算对，拖节点时它不会跟。所以「要跟随的连线」写成 `"t": "arrow", "head": "none"`，外观就是一条线。

只有标题、图例、游离注释才用独立的 `text`，内容写在 `text` 字段（不是 `label`）。**判断标准：这个词会跟着图形动吗？会就用 `label`。**

下例先创建两个节点，再创建连接它们的箭头。

```json
[
  { "id": "reg-start", "t": "ellipse", "x": 435.5, "y": 171, "w": 180, "h": 66,
    "s": "#c2410c", "bg": "#fed7aa", "clean": true, "label": "开始" },
  { "id": "reg-phone", "t": "rectangle", "x": 425.5, "y": 330, "w": 200, "h": 66,
    "s": "#1e40af", "bg": "#dbeafe", "clean": true, "label": "输入手机号" },
  { "id": "ar-1", "t": "arrow", "from": "reg-start", "to": "reg-phone" }
]
```

判定分支长这样——「是」写在箭头上，不是一个孤零零的 text：

```json
[
  { "id": "reg-valid", "t": "diamond", "x": 445.5, "y": 480, "w": 160, "h": 110,
    "s": "#854d0e", "bg": "#fef9c3", "clean": true, "label": "格式正确？" },
  { "id": "reg-code", "t": "rectangle", "x": 425.5, "y": 680, "w": 200, "h": 66,
    "s": "#1e40af", "bg": "#dbeafe", "clean": true, "label": "输入验证码" },
  { "id": "reg-bad", "t": "rectangle", "x": 140, "y": 505, "w": 180, "h": 60,
    "s": "#991b1b", "bg": "#fee2e2", "clean": true, "label": "格式错误" },
  { "id": "ar-yes", "t": "arrow", "from": "reg-valid", "to": "reg-code", "label": "是" },
  { "id": "ar-no", "t": "arrow", "from": "reg-valid", "to": "reg-bad", "label": "否", "s": "#991b1b" }
]
```

双端绑定的 `arrow` 可以省略点列和坐标。需要一端自由时只指定另一端的 `from` 或 `to`，并用原点和点列明确自由端位置。新写点列从 `[0,0]` 开始，导入点列首点每轴偏差不超过 1 像素会自动归一，超出会被拒绝。
两端都自由飘的线用 `pts`，形如 `{"id":"l1","t":"line","x":0,"y":0,"w":0,"h":0,"pts":[[0,0],[60,40]]}`。

**便签（原生 stickynote）** 适合 待办、结论、说明这类软注释。它永远是实底卡片，文字只能写在 `label` 里：

```json
{ "id": "note-1", "t": "stickynote", "x": 120, "y": 80, "w": 240, "h": 160,
  "bg": "#ffdf6b", "s": "#1e1e1e", "label": "待确认：退款入口是否保留" }
```

修改已有便签用 `{"op":"update","id":"note-1","set":{"label":"已确认"}}`。新建空白便签可省略 `label`。

**连线标签位置**　以下图元是前面分支样例中 `ar-yes` 的另一种写法，替换原定义即可。已有连线要调整标签位置时用 `update` 的 `set:{lp:0.25}`，不要重复新增同名箭头。

```json
{ "id": "ar-yes", "t": "arrow", "from": "reg-valid", "to": "reg-code", "label": "是", "lp": 0.25 }
```

**基数箭头（ER 图）**：起点/终点各自写 `startHead` / `head`：

```json
[ { "id": "e-user", "t": "rectangle", "x": 80, "y": 80, "w": 180, "h": 64, "label": "用户" },
  { "id": "e-order", "t": "rectangle", "x": 480, "y": 80, "w": 180, "h": 64, "label": "订单" },
  { "id": "e-1", "t": "arrow", "from": "e-user", "to": "e-order", "startHead": "cardinality_one", "head": "cardinality_zero_or_many", "label": "下单", "lp": 0.5 } ]
```

## 新画结构图与 Mermaid

新画流程图、时序图、类图、状态图、ER 图等，调用 `board_draw_mermaid`，传入 `title` 与 `mermaid`。已有图只改局部时沿用原图元 ID，优先走补丁。以下为 `mermaid` 字段内容。

```
flowchart TD
  A[开始] --> B{格式正确?}
  B -->|是| C[输入验证码]
  B -->|否| D[格式错误]
```

- 默认新建画板。仅在用户明确指定已有画板时传 `boardId`，先读板确认目标。`mode:"append"` 在下方追加，新图元排在已有图层上方，保留原图元顺序；`mode:"replace"` 会清空原图，只在用户明确要求整体替换时使用。避免为调整排版重复追加。
- 转换后检查实际结果。原生图元可读回后按支持范围编辑，ID 由转换器生成。若 `fallback:"image"`（如甘特图、思维导图等可能降级），整图是嵌入图片。不能用补丁逐节点编辑或单独移动、缩放、替换图片。需要改内容时取得 Mermaid 源文，确认新建或替换范围再转换。

## 自检、预览与页面任务

- `board_check` 可在无页面时检查绑定、标签、折点等结构。核对错误与可疑项，尤其注意跨区箭头。检查通过仍可能有遮挡。
- 需要看排版时调用 `board_render({boardId})`，完成后读取返回的 PNG 路径。`live` 来自主白板当前画布，`disk` 来自保存文件，可能不含未保存的手绘。预览卡读已保存版本。渲染与 Mermaid 转换依赖页面，普通查询和数据补丁不依赖页面。
- 页面任务可能直接完成，也可能返回 `taskId` 和预览卡。无需预先分享。收到等待中或执行中的任务，用 `board_task_status({taskId,waitMs:1500})` 查询，`waitMs` 可取 0–10000。未完成前不要重发。过期或后端重启先读板确认实际结果。
- `board_share` 用于单独分享非空画板的只读视图，可带 `note`。分享任务创建时已完成。`board_patch` 的 `showPreview` 直接附改动卡，不要求另查任务。只有实际返回 `taskId` 时才查询。
- 只有宿主明确提供对应卡的 `cardInstanceId` 时才可选传给 `board_task_status`，一次绑定不可改配。`pc` 是卡片标识，不能替代任务 ID、实例 ID 或授权。不要猜测最近的卡或画板。
## 新图的默认设计建议

已有画板保持原样式和排布，用户给出的设计要求优先。只改局部时不要重排全图。

### 配色（语义固定，不要自创）

| 用途 | 填充 | 描边 |
| --- | --- | --- |
| 入口 / 主流程 | `#dbeafe` | `#1e40af` |
| 数据 / 成功 | `#dcfce7` | `#166534` |
| 判断 / 条件 | `#fef9c3` | `#854d0e` |
| 错误 / 关键路径 | `#fee2e2` | `#991b1b` |
| 外部服务 / 存储 | `#f3e8ff` | `#6b21a8` |
| 常规处理步骤 | `#e0f2fe` | `#0369a1` |
| 起点 / 触发 | `#fed7aa` | `#c2410c` |
| 分组 / 泳道底 | `#f1f5f9` | `#475569` |

文字：标题 `#1e293b`，标签 `#334155`，辅助说明 `#64748b`。

遵循 **60-30-10**：60% 留白，30% 主色，10% 高亮色。

### 字号层级

标题 28 · 分组标题 24 · 节点标签 20 · 补充说明 16 · 批注 14

### 容器克制

标题、图例和游离注释用独立 `text`。属于形状的文字和箭头分支条件用 `label`，这样拖动时能跟随。

### 尺寸与间距

形状宽度按标签文字长度推算：拉丁字符 `max(160, 字符数 × 9)`，中文 `max(160, 字符数 × 18)`，再加 20px 内边距。

- 带文字的连线间距：150–200
- 无文字的连线间距：100–120
- 同列元素垂直间距：100

新图可用半像素坐标微调线条，已有图元按用户指定距离移动。

### 连线语义

- 实线 = 主流程
- `dash: "dashed"` = 返回 / 异步 / 回调 / 回环
- 弱依赖用 `dash: "dotted"`

箭头两端会自动吸附到绑定元素的边缘，**但你要把它们放得够远**——中间至少留 100 的空隙，箭头才有东西可画。元素挨在一起时绑定箭头会显得很挤。

**连线的两种写法，按要不要跟随来选：**

- 需要跟随节点时用 `arrow` 并指定 `from`、`to`。有方向的流程保留箭头；无方向的连接才设 `head:"none"`。
- `line`：固定线段。写 `from`/`to` 会在写入时算好位置，写 `pts` 则完全由你定；无论哪种，拖图形时它都不动。留给坐标本来就固定、不打算再动的辅助线。

### 图式选择

| 关系 | 画法 |
| --- | --- |
| 一对多（广播 / 分发） | 扇出：一个节点，多条箭头 |
| 多对一（聚合 / 合并） | 汇聚：多条汇入一个 |
| 层级（父子） | 树：主干 + 分支 + 自由浮动文字，**不要用一串矩形** |
| 循环 / 反馈 | 环：节点排成圆，箭头绕回起点 |
| 多步处理 | 流水线：从左到右排开 |
| A 与 B 对比 | 并排两列，共用基线 |
| 阶段划分 | 留白或一条虚线分隔，不要画满框 |
| 边界不清的状态 | 云朵状椭圆重叠 |

时间轴就是一条基线加几个点；层级就是线和文字。**结构本身在表达含义，填充色块留给真正的组件。**

## 删元素

删除指定对象时先读 `ids`，预演 `board_patch` 的 `{"op":"remove","id":"review"}`，核对同删标签和联动箭头，再按已确认范围提交。不要手写 `isDeleted`、删资源或把剩余图元拼成整板回写。`board_delete` 会删除整张画板，只用于明确授权的整板删除。

## 提交前复核

核对目标板、图元归属、版本、变更范围和未决任务。用户只要求改一处时，不为统一配色或尺寸改动其他区域。说明实际写入结果、定位卡是否可用及尚未核实的视觉效果。
