# 适配新版 OpenCode 核心

[English](ADAPTATION.md) | **简体中文**

本文说明 oc-media 如何把音视频投递给模型、为什么新版 OpenCode 发布后它会坏掉，以及坏掉时该怎么一步步诊断和适配。写这份文档的目的，是让你（或你的 AI）在维护者还没来得及适配时，也能自己动手修。

## 工作原理

```
read(某个.mp4)
  │
  ├─ 非媒体 / 已关掉的模态 ───────────────► 原生 read（原封不动）
  │
  ├─ 能力门禁（models.dev 目录：这个模型声明支持音视频吗？）
  │     ├─ 无数据 ─► 失败关闭（“能力未知”）
  │     ├─ 声明不支持 ─► 精确拒绝（点名文件 / 模态 / 模型）
  │     └─ 声明支持 ─► 继续
  │
  ├─ 投递决策（取目录中的传输 package 字段）
  │     ├─ Google 包（generate-content / interactions）
  │     │     └─► 类型化直送：返回原生形状的媒体结果，
  │     │         由核心派发层降低为服务商媒体部件
  │     └─ 其他所有已声明的路由
  │           └─► 注入投递：只返回纯文本备注
  │               "[media attached: … #token]"，字节进入暂存（按会话隔离），
  │               等待拼进原始请求
  │
  └─ 派发时把暂存字节拼进发出的请求：
        · Chat 请求体（body.messages）：input_audio / video_url 部件
        · Responses 请求体（body.input）：input_audio / input_video 部件，
          放在工具结果组之后的用户消息里
        · 经 http.request 钩子，或在走 WebSocket 传输时经
          experimental.ws.send 钩子
```

有三条不变量是承重墙（完整清单见 AGENTS.md）：

1. **能力门禁永不绕过。** 注入只对派发模型在目录中声明支持的模态触发。插件存在的意义是让媒体绕过*协议适配器*，不是给无能力的模型硬塞能力。
2. **传输资格来自目录字段**（传输 `package`），绝不写死模型名单。
3. **暂存条目归会话所有**，并由备注文本中嵌入的不可猜测令牌索引。绝不能退化为按文件名匹配。

## 为什么版本会把它弄坏

插件挂靠的是不属于稳定公开 API 的内部行为。核心在以下任一表面上的变化都可能打断投递：

| 核心表面 | 历史上发生过的变化 |
|---|---|
| `ReadTool` 输出结构 | v2.4：结果校验改为 `{type:"media",uri,mime,name}` 而非 `{type:"file",…,content,encoding}`——靠自动检测结构适配（`detectMediaOutputFormat`） |
| 发出请求体的压缩 | v2.4+：大 JSON 请求带 `Content-Encoding: gzip` 发送；注入钩子必须解压、拼接、再按同一约定重压缩 |
| 核心派发剥离 | v2.5.x：类型化音视频部件除非模型 api 是 `generate-content`/`interactions` 一律被剥离（核心 `SessionModelRequest.unsupportedMedia` 里的 `AUDIO_VIDEO_APIS` 白名单），哪怕模型声明了该模态 |
| 传输选择 | 部分网关的 Responses 模型改走有状态 WebSocket 传输；`http.request` 钩子根本看不到这类请求——投递必须改到 `experimental.ws.send` 帧上做 |
|原生 read 的媒体摄入 | v2.5.x：原生 read 自己摄入音视频并*成功*返回，外部路径上若直接返回它的结果，就会绕过插件的暂存路径 |
| 目录形状 | `Model.Info.capabilities.input`（现为字符串）和 `package` 字段语义是插件唯一的数据来源；它们改名或换格式时，决策会静默翻转 |

## 按症状诊断

先固定一个复现：用几秒钟的短片，在每条你关心的路由上各测一遍——一条类型化直送路由（Google）、一条 Responses 路由、一条 Chat 路由；工作区内和工作区外的文件；音频和视频都要测。

观察插件工作状态的方法是看 OpenCode 日志里的 `[oc-media]` 行（在下面几个决策点临时加调试日志会快很多——加日志、复现、然后删掉再提交）：

| 症状 | 断掉的环节 | 看哪里 |
|---|---|---|
| 工具结果显示 `Video read successfully` 紧跟着 `ERROR: Cannot read … (this model does not support video input)` | 类型化媒体到了核心派发层被剥离 | 核心 `session/model-request.ts` 里的 `unsupportedMedia`：能力列表**以及** api 白名单；再看插件的投递决策：这条路由被判成类型化直送了吗？ |
| 工具结果是插件自己的 `… does not support audio/video input (mime type: …)` | 插件能力门禁说不支持 | `capabilities.ts` 的推导对着线上的 `ctx.model.list()` 形状核对：`capabilities.input` 条目还是字符串吗？`findModel` 还匹配得上吗？ |
| 工具结果是 `… capabilities … are unknown …` | 插件的目录快照里找不到这个模型，或输入列表缺失 | `capability-cache.ts` 快照；目录刷新时机 |
| 工具结果只有 `[media attached: … #token]`，模型却说看不见/听不见 | 注入没有匹配上发出的请求体/帧 | 钩子触发了吗？触发时暂存区多大？请求体形状（`messages` vs `input` vs 其他）？暂存查找（会话 id、令牌）？压缩解码？把请求体顶层键和注入计数打出来看 |
| Responses 模型上连钩子日志都没有 | 请求压根不经过 `http.request` | 传输是 WebSocket：改到 `experimental.ws.send` 钩子里拼接 |
| 报错里提到 `media`/`file` 输出类型的结构校验错误 | `ReadTool` 输出结构又变了 | 对着新结构在 `media-read.ts` 里重跑输出格式检测 |
| 工作区内文件能读、工作区外文件不行（或反之） | `executor.ts` 的外部目录流程 | 原生 read 的结果处理：原生现在是成功还是失败，和插件假设的一样吗？ |
| 同一模型这个网关能读、那个网关不行 | 网关对内容部件的校验/翻译不同 | 抓发出请求体的键名对比（绝不记录媒体字节本身），看各网关接受的部件形状；`transport-refusals.ts` 里学到的传输拒绝机制最终应能绕开被拒绝的网关 |

## 适配手册

1. **钉住版本。** 记下 OpenCode 版本（最后一个能用的、第一个坏掉的）和插件提交。用 6 秒短片复现；片子同时放工作区外（临时目录）和工作区内——两条路径行为不同。
2. **对比核心源码。** 按发布标签浅克隆两个版本（`git clone --depth 1 --branch <tag> --filter=blob:none --sparse`），对照这几个文件看差异：
   - `packages/core/src/session/model-request.ts`（派发剥离、钩子顺序）
   - `packages/core/src/tool/plugin/read.ts` 与 `read-filesystem.ts`（原生 read、输出结构、媒体摄入）
   - `packages/core/src/plugin/hooks.ts` 与 `packages/plugin/src/effect/session.ts`（钩子种类、作用域、`has`/`trigger` 规则）
   - `packages/core/src/model.ts`（目录 `Info` 形状：`capabilities.input`、`package`、`api`）
3. **先加日志，别猜。** 在这几个点临时加 `Effect.logWarning`：投递决策（模型、package、结果）、钩子入口（暂存区大小）、拼接之后（请求体顶层键、注入计数）。复现、看日志、然后删掉调试行——只保留“暂存区非空却什么都没匹配上”这类永久警告。
4. **在接缝处最小修复。** 在刚好断掉的那一层做最小改动（结构检测、请求体解压/重压、投递分类、请求体形状拼接、钩子选择）。守住上面的不变量；从目录字段推导，别写死模型名单。
5. **验证。** 跑 `bun run typecheck` 和 `bun test`（注意：在 Windows 上若检出路径含空格，`imports.test.ts` 有一个既存失败——用无空格路径跑，或接受这一个失败）。然后实测矩阵：Google 直送路由、Responses 路由、Chat 路由 × 音频/视频 × 工作区内/外路径。插件会随文件编辑热重载（看日志里的 `loading plugin`）；如果钩子看起来还是旧的，重启服务并开新会话，以此为准。
6. **发布。** 提交信息里点名所适配的核心变化（例如 “adapt to v2.5.x core stripping”），更新 README 里的版本支持说明，并向你维护的分支提 PR。

## 已知限制：Messages 形状的路由

在 OpenCode Go 的 Messages 路由上（例如 `qwen3.8-flash`），实测了五种拼法（2026-12）：同级/嵌套的 `video_url`、同级/嵌套的图片块、嵌套的 document 块。结果分别是网关参数错误、静默丢弃、上游“图片格式不合法”错误、传上 DashScope 但模型仍无感知、以及 PDF 文本提取失败。该路由的网关翻译无论哪种形状都不能把可感知的视频送到模型面前，因此插件故意不在 `tool_result` 块里拼接——模型收到诚实的 `[media attached: …]` 占位符，而不是错误或猜测。如果该网关将来开始转发上游能消费的形状，再重新评估此处。

## 版本支持说明

| OpenCode 核心 | 插件状态 |
|---|---|
| v2.4 之前（file 输出结构） | 支持（结构自动检测） |
| v2.4.x | 支持（结构检测 + 压缩请求体注入） |
| v2.5.x | 支持（Google 包走直送；其余已声明路由经 HTTP 和 WebSocket 帧注入；外部原生音视频成功回落） |
| V2 插件 API 之前 | 不支持——插件只支持 Effect 形态的 V2，找不到原生 `read` 工具时会警告并自禁用 |

拿不准时，就把一组能用的组合（核心版本 + 插件提交）冻结在一起，适配好之后再整体升级。
