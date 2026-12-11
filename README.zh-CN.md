# oc-media

[English](README.md) | **简体中文**

**[OpenCode](https://opencode.ai) 插件：** 让原生 `read` 工具能读取**音频**和**视频**文件——就像它现在读取图片和 PDF 一样——并根据 OpenCode 从 [models.dev](https://models.dev) 得到的模型目录，为每个模型调整 Read 工具自身的描述。

本仓库是针对 **OpenCode v2.5.x** 适配的活跃维护分支，基于 [wodnerpie/oc-media](https://github.com/wodnerpie/oc-media)（MIT 许可证）。本仓库已发布到 npm（`@scsndbb/oc-media`），见[安装](#安装)。

![演示：OpenCode 通过 oc-media 读取视频文件，模型描述画面与旁白](assets/demo.gif)

没有任何模型名单是写死的。插件按会话、逐个模型询问：*“这个模型能内联读取音视频吗？”*——然后据此行事：

| 当前模型… | 对音视频文件使用 `read` 时 | Read 工具描述的说法 |
|---|---|---|
| **能读取这类媒体**（例如 Gemini） | 把字节以真实媒体内容附件的形式送入（`Audio/Video read successfully`） | 声称自己能读音视频文件 |
| **声明支持，但其 api 不是 `generate-content`/`interactions`**（Chat 或 Responses 路由，例如 OpenCode Go、OpenRouter、DeepInfra 等） | 通过**原始请求体**投递字节（Chat 请求体拼入 `input_audio` / `video_url`，Responses 请求体拼入 `input_audio` / `input_video`，在最后一刻经 HTTP 或 WebSocket 帧拼入）——模型真的能听见/看见 | 声称自己能读音视频文件 |
| **无法读取**（例如 Claude、GPT） | 以精确的工具错误失败，错误中点名文件、模态和模型 id | 对音视频**只字不提** |
| **没有能力数据** | 失败关闭，报“能力未知”错误（另有 `allowUnknown` 逃生口） | 对音视频只字不提 |

## 安装

```jsonc
// opencode.json(c)
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@scsndbb/oc-media@latest"]
}
```

注意：不带作用域的 `oc-media` npm 包是原作者的旧发布版本（0.1.2），**不包含**本仓库的 v2.4/v2.5 适配——请使用上面的作用域包名。

想从检出目录运行（拿最新未发布代码、调试）？克隆本仓库并让 OpenCode 加载你的检出目录：

```sh
git clone https://github.com/hhhhhhh520/opencode-oc-media.git
```

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-oc-media"]
}
```

路径填你克隆目录的绝对路径。更新时在检出目录里 `git pull` 即可——OpenCode 会原样加载该目录里的插件。

## 它在底层做了什么

- 插件通过官方的 `ctx.tool.transform` API **包装原生 `read` 工具**。文本文件、图片、PDF、找不到文件时的提示体验（如 “Did you mean…?”）、目录、外部目录权限弹窗——**全部保持与原生逐字节一致**，因为插件捕获的是原执行器并委托它执行。插件只拦截扩展名映射为 `audio/*` 或 `video/*` 的文件。
- 对可读取的媒体，它返回**与原生工具返回图片/PDF 时相同的结构**（`{ text, 带 data URL 的文件部件 }`），这样 OpenCode 自己的协议层（`toolFileMedia`）就能把它降低为服务商媒体部件；会话中途切换模型时，OpenCode 自己的 `unsupportedParts` 剥离逻辑也能保证历史记录安全。
- **媒体扩展名从不被盲目信任。** 路由进入媒体路径之前会先做 1 KiB 内容探测（原生二进制规则加上已知容器签名）——所以映射到 `video/mp2t` 的 `.ts` TypeScript 源码，仍归原生文本读取处理，而不会被当成视频拒绝（或被当成假 MPEG 流附件）。
- **非 Google 路由的原始请求体投递。** OpenCode 的 OpenAI-Chat 协议适配器会直接拒绝音视频媒体部件（`OpenAI Chat does not support media type audio/wave`）——而且是在任何 HTTP 请求发出之前，所以没有任何钩子能修复类型化请求。并且自 v2.5.x 起，核心派发会剥离所有 api 不是 `generate-content`/`interactions` 的类型化音视频部件，哪怕模型声明了该模态。因此在除 Google 类型安全包以外的所有路由上（由目录中的传输 `package` 字段判定，绝不写死模型名单），读取结果改为携带一段纯文本备注，字节则进入内存暂存；`http.request` 会话钩子——或在走 WebSocket 传输时改由 `experimental.ws.send` 钩子——在最后一刻把服务商原生内容部件拼进原始 JSON 请求体。工具读取的音频（`input_audio`）放在整个工具结果组之后的用户消息里；原始音频工具结果保持不变。视频在 Chat 请求体中保持内联（`video_url`）；在 Responses 请求体中以 `input_video` 部件放在合成的用户消息里投递。额外那条用户消息只存在于发出的请求中，不进入保存的历史。注入只会对派发模型声明支持的模态触发。**暂存是按会话隔离的**：每条备注都嵌入读取时生成的随机 128 位附件 ID，每个暂存条目都归读取它的会话所有，查找时还会核验归属——所以一个会话的请求永远拿不到另一个会话缓存的媒体，哪怕备注原文一字不差地出现在它的消息里。会话删除时条目即被丢弃，只有该会话的 fork 才能继承。
- **外部目录读取回落到插件路径。** 自 v2.5.x 起，原生 read 会自己摄入音视频并对外部文件成功返回；直接返回那个类型化结果会绕过暂存/注入，并在派发时被剥离。因此原生调用完成外部目录审批之后，音视频媒体的成功结果会回落到插件路径，由上面的流程重新读取并投递。
- Read 工具的**描述**会在每次派发时通过会话钩子重写，所以有能力的模型能学会*何时*对媒体使用 `read`，而无能力的模型永远看不到它无法兑现的承诺。有媒体能力的模型还会额外得到**一行系统提示**，说明 read 工具可以直接投递音视频、超限文件应该用 FFmpeg 压缩成 MP4/MP3 而不是抽帧——实践证明，单靠工具描述在规划阶段太容易被跳过。
- 拒绝发生在任何文件读取或权限弹窗**之前**，错误面向模型、措辞明确：

  ```
  Cannot read "demo/song.mp3": the current model (anthropic/claude-sonnet-4-5) does not
  support audio input (mime type: audio/mpeg), so the file cannot be attached as inline
  audio media.
  ```

  （有能力模型的描述和大小超限错误都会引导智能体用 FFmpeg 把超限文件保守地压缩成 MP4/MP3 并读取压缩后的文件，而不是退而求其次去读抽帧。）

## 选项

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-oc-media",
      "options": {
        "maxBytes": 20971520,     // 内联附件的最大媒体文件大小（默认 20 MiB——
                                  // 即 OpenCode 自身的媒体上限 / Gemini 内联预算）
        "allowUnknown": false,    // 允许为没有能力数据的模型附件媒体吗？
        "matchAllClaims": true,   // 是否也修剪纯文本模型对图片/PDF 的描述声称
        "audio": true,            // 按模态的开关
        "video": true,
        "inject": true            // 类型层无法承载时，经原始请求体投递媒体（v2.5.x 起核心派发剥离所有非 Google api 的类型化媒体；OpenCode Go、OpenRouter 等）
      }
    }
  ]
}
```

## 实测记录

- **当前版本 — OpenCode v2.5.1**（对 OpenCode Go 网关实测）：`opencode-go/muse-ember-1.1-free` 读取一段 6 秒 MP4，画面帧和内嵌旁白均被感知（Responses 走 WebSocket），工作区外和工作区内路径都通过；`opencode-go/muse-spark-1.3-contributor` 读取了该 MP4，并正确转写了 MP3 旁白（仅在片段从半句切入处有少量误差）；`opencode-go/mimo-v2.6-flash` 经 Chat/HTTP 读取了 MP4 的画面帧和屏幕文字（这条路由没有拿到音轨，旁白来自画面内嵌字幕）；`opencode-go/qwen3.8-flash`（Messages 路由）**网关不支持**——实测五种拼法均被丢弃、拒绝或模型无感知，因此插件故意在那里只留占位符备注（见[适配手册](ADAPTATION.zh-CN.md)）。

早期验证（OpenCode 2.0.26 / 2.4.3）：

- **无能力的模型上失败关闭**：在运行 claude-haiku 的会话里对 `demo.wav` 使用 `read`，会产生面向模型的拒绝消息，点名实际运行的模型和 mime 类型。已通过 REST 驱动的隔离 `opencode serve` 验证。
- **有能力的模型上成功附件**：在运行支持视频模型的会话里对 `demo.mp4` 使用 `read`，会以 `[{text "Video read successfully"}, {file data:video/mp4;…}]` 完成——工具结果里是真实媒体字节，和原生图片读取完全一致。
- **经 OpenCode Go 的原始请求体投递**（`opencode-go/mimo-v2.6-flash`，其类型层会直接拒绝音视频的路由）：对一段对话语音 WAV 使用 `read`，得到了正确转写——*"It's speech… 'Hello friend, welcome to our dubbing game'"*；对一个 2.1 MB 的 MP4 使用 `read`，得到了对实际画面的详细描述（正确识别出 Sintel 预告片的暴风雪开场、黑白画面以及持杖女子）。两者都以 `input_audio` / `video_url` 部件的形式，在类型层拒绝之后、于 `http.request` 钩子处拼进原始请求体投递。

已知限制（内联附件的固有限制，不涉及转码）：

- 大于 `maxBytes` 的媒体会被拒绝，错误文本明确指示智能体用 FFmpeg 压缩（视频用 MP4，音频用 MP3）并读取压缩后的文件。
- **在 OpenCode Go 上，容器比编码器更重要——而且 MKV/WebM 会被自动处理。** 已实测 `opencode-go/mimo-v2.6-flash`：AV1、VP9、Opus、FLAC、M4A、MP3、WAV 都被模型真正*感知*到（语音被转写、场景被正确描述），但视频*容器*必须是 MP4/WMV/MOV/AVI——MKV 和 WebM 会被网关以 `invalid video format, only mp4/wmv/mov/avi are supported` 拒绝。因此在这类路由上，插件会在投递前**把 MKV/WebM 复用封装成 MP4**：合适的编码器优先流复制（AV1、VP9、Opus 都适用），仅音频转码以挽救 Vorbis（WebM 常见），最后一招全量转码——如果 FFmpeg 实在做不到，则给出明确可操作的错误。这也是 FFmpeg 指引把压缩目标定为 MP4 的原因。
- **服务商协议 ≠ 目录声称——插件会自愈并照常投递。** 能力数据来自 models.dev，只是模态级别的，它说不了某个具体*传输*的情况。已在测试机上可用的每种传输上实测验证：OpenCode Go（glm-5.3-flash 视频、space-bunny 视频、mimo-v2.6-flash 音频）和 OpenRouter（google/gemini-2.5-flash 视频）都有目录声称支持音视频输入的模型，但每一家都会**在 OpenCode 自己的 OpenAI-Chat 协议降低阶段拒绝类型化媒体部件**，报错 `provider.invalid-request: OpenAI Chat does not support media type audio/wave|video/mp4`。这是类型层的限制，不是模型的限制——所以插件绕路解决：对 Chat 形状的传输（由目录的传输 `package` 字段判定）和任何已学习到拒绝的路由，读取结果携带备注，媒体在 `http.request` 钩子处拼进原始请求体（`input_audio` / `video_url`），OpenCode Go 网关会转发——已实测验证。自 v2.5.x 起，核心派发还会在除 `generate-content`/`interactions` 以外的所有 api 上剥离类型化媒体部件，且 OpenCode Go 上的 Responses 模型走 WebSocket 传输、帧不经过 `http.request`；因此投递还在 `experimental.ws.send` 钩子处拼接 Responses 请求体（见[适配手册](ADAPTATION.zh-CN.md)）。当某条未知路由上真的学到了拒绝时（第一次尝试），重试会被否决，无法投递的类型化媒体会从后续*发出*的请求中剥离以保证会话继续工作，后续读取改走注入投递。想退回保守的前置拒绝行为，可设置 `"inject": false`。协议原生承载媒体的路由（例如原生 Google 服务商）保持类型化路径。关于缺口的反馈请指向 [issues](https://github.com/hhhhhhh520/opencode-oc-media/issues)。
- 非常老旧的 OpenCode 构建（V2 插件 API 之前）不受支持；插件找不到原生 `read` 工具时会发出警告并自行禁用。

## 本地开发

```sh
bun install
bun test          # 单元+集成测试套件（决策矩阵、描述、包装流程等）
bun run typecheck # tsc --noEmit
```

**实测检查。** 把一个测试项目指向你的检出目录：

```jsonc
// <test-dir>/opencode.jsonc
{ "plugins": ["/path/to/opencode-oc-media"] }
```

然后在该目录运行 `opencode run`。两个踩过坑的注意事项：

- **插件源码改动会自动热重载**（当前 OpenCode 会监视文件变化，看日志里的 `loading plugin`）。如果新会话行为还是像旧版，重启后台服务（`opencode service restart`）再开新会话——这两步组合才是权威验证方式。
- 包根目录的 `index.ts` 桶文件是必需的：OpenCode 的加载器对本地目录插件按根文件候选（`server`，其次 `index`）解析，并忽略目录来源的 `package.json` 的 `exports` 映射——目录里没有根 `index` 的插件会解析失败且静默无声。

架构笔记见 [AGENTS.md](AGENTS.md)。

如果新版 OpenCode 发布后插件还没来得及适配，[适配手册](ADAPTATION.zh-CN.md) 说明了工作原理和逐步排查方法——你（或你的 AI）照着做就能自己修，不必等维护者。
