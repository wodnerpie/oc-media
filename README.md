# oc-media

**English** | [简体中文](README.zh-CN.md)

**[OpenCode](https://opencode.ai) plugin:** teaches the native `read` tool to ingest **audio**
and **video** files — exactly like it already ingests images and PDFs — and adapts the Read
tool's own description to each model's real capabilities, using the model catalog OpenCode
derives from [models.dev](https://models.dev).

This repository is the actively maintained fork adapted for **OpenCode v2.5.x**,
based on [wodnerpie/oc-media](https://github.com/wodnerpie/oc-media) (MIT licensed).
Published on npm as `@scsndbb/oc-media` — see [Install](#install).

![Demo: OpenCode reads a video file with oc-media — the model describes the frames and narration](assets/demo.gif)

No model lists are hardcoded. The plugin asks, per session, per model: *"can this model ingest
inline audio/video?"* — and behaves accordingly:

| The current model… | `read` on an audio/video file | Read tool description claims |
|---|---|---|
| **ingests that media** (e.g. Gemini) | attaches the bytes as real media content (`Audio/Video read successfully`) | says it can read audio/video files |
| **advertises it, but its api is not `generate-content`/`interactions`** (Chat or Responses routes, e.g. OpenCode Go, OpenRouter, DeepInfra…) | delivers the bytes through the **raw request body** (`input_audio` / `video_url` on Chat bodies, `input_audio` / `input_video` on Responses bodies, spliced in at the last moment over HTTP or WebSocket frames) — the model really hears/sees them | says it can read audio/video files |
| **cannot ingest** (e.g. Claude, GPT) | fails with a precise tool error naming the file, the modality, and the model id | makes **no** audio/video claim at all |
| has **no capability data** | fails closed with an "capabilities unknown" error (+ `allowUnknown` escape hatch) | makes no audio/video claim |

## Install

```jsonc
// opencode.json(c)
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@scsndbb/oc-media@latest"]
}
```

Note: the unscoped `oc-media` npm package is the original author's older
release and does **not** include the v2.4/v2.5 adaptations in this repository
— use the scoped package above.

Prefer running from a checkout (latest unreleased code, debugging)? Clone
this repository and point OpenCode at your checkout instead:

```sh
git clone https://github.com/hhhhhhh520/opencode-oc-media.git
```

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-oc-media"]
}
```

Use an absolute path to your clone. To update, `git pull` in the checkout —
OpenCode loads the plugin from that directory as-is.

## What it reaches for under the hood

- The plugin **wraps the native `read` tool** through the official `ctx.tool.transform` API.
  Text files, images, PDFs, missing-file UX ("Did you mean…?"), directories, external-directory
  permission prompts — **all remain byte-for-byte native** because the original executor is
  captured and delegated to. The plugin only intercepts files whose extension maps to
  `audio/*` or `video/*`.
- For ingestible media it returns the **same result shape the native tool returns for
  images/PDFs** (`{ text, file content with a data URL }`), so OpenCode's own protocol layer
  (`toolFileMedia`) lowers it into provider media parts, and OpenCode's own
  `unsupportedParts` stripping keeps history safe if the session switches models mid-flight.
- **Media extensions are never trusted blindly.** A 1 KiB content probe (the native binary
  rule plus known container signatures) runs before the media path — so `.ts` TypeScript
  source, which the mime database maps to `video/mp2t`, stays with the native text read
  instead of being rejected as video (or attached as a fake MPEG stream).
- **Raw-body delivery for non-Google routes.** OpenCode's OpenAI-Chat protocol adapter refuses
  audio/video media parts outright (`OpenAI Chat does not support media type audio/wave`) —
  before any HTTP request exists, so no hook can repair the typed request. And since v2.5.x,
  core dispatch strips typed audio/video parts on every api except
  `generate-content`/`interactions`, even when the model declares the modality. On every
  route except the Google typed-safe packages (detected from the catalog's transport `package`,
  never a hardcoded model list) the read result instead carries a plain-text note while the
  bytes go into an in-memory stash; the `http.request` session hook — or the
  `experimental.ws.send` hook when the model rides the WebSocket transport — splices
  provider-native content parts into the raw JSON body at the last moment. Tool-read audio
  (`input_audio`) goes in a user message after the entire tool-result group; the original
  audio tool result stays unchanged. Video stays inline on Chat bodies (`video_url`); on
  Responses bodies it is delivered as an `input_video` part in a synthetic user item. The
  extra user message exists only in the outbound request, not in saved history. Injection
  only fires for modalities the dispatching model declares.
  **The stash is session-scoped**: every note embeds a random
  128-bit attachment ID minted at read time, every stash entry is owned by the session that
  read it, and lookups verify that ownership — so a request from one session can never
  receive media cached by another, even if the exact note text appears in its messages.
  Entries are dropped when their session is deleted and are inherited only by forks of that
  session.
- **External-directory reads fall through to the plugin path.** Since v2.5.x the native read
  ingests audio/video itself and succeeds on external files; returning that typed result
  directly would bypass stash/injection and be stripped at dispatch. After the native call
  performs the external-directory approval, an audio/video media success therefore falls
  through so the bytes are delivered by the plugin path above.
- The Read tool **description** is rewritten per dispatch via session hooks, so a capable
  model learns *when* to reach for `read` on media — and an incapable one never sees a claim
  it can't fulfill. Media-capable models also get one **system-prompt line** saying the read
  tool delivers audio/video directly and that oversize files should be compressed with
  FFmpeg (MP4/MP3) rather than sampled as frames — the tool description alone proved too
  easy to skip at planning time.
- Rejections happen **before** any file read or permission prompt, with model-facing errors:

  ```
  Cannot read "demo/song.mp3": the current model (anthropic/claude-sonnet-4-5) does not
  support audio input (mime type: audio/mpeg), so the file cannot be attached as inline
  audio media.
  ```

  (Capable models' descriptions and the size error both direct the agent to use FFmpeg
  conservatively to compress an oversize file to MP4/MP3 and read the compressed file,
  rather than falling back to extracted frames.)

## Options

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-oc-media",
      "options": {
        "maxBytes": 20971520,     // largest media file attached inline (default 20 MiB —
                                  // OpenCode's own media limit / Gemini inline budget)
        "allowUnknown": false,    // attach media for models with no capability data?
        "matchAllClaims": true,   // also trim image/PDF claims for text-only models
        "audio": true,            // master switch per modality
        "video": true,
        "inject": true            // deliver media through the raw request body when the
                                  // typed layer can't carry it (all non-Google routes since
                                  // OpenCode v2.5.x dispatch stripping; OpenCode Go, OpenRouter…)
      }
    }
  ]
}
```

## Verified live

- **Current — OpenCode v2.5.1** (against the OpenCode Go gateway): `opencode-go/muse-ember-1.1-free`
  read a 6-second MP4 with frames and embedded narration perceived (Responses over WebSocket),
  from both external and internal paths; `opencode-go/muse-spark-1.3-contributor` read the MP4
  and correctly transcribed the MP3 narration (minor errors only where the clip starts
  mid-sentence); `opencode-go/mimo-v2.6-flash` read the MP4 frames and on-screen text over
  Chat/HTTP (its audio track was not obtained, so narration came from the burned-in subtitles);
  `opencode-go/qwen3.8-flash` (Messages route) is **not supported by the gateway** — five
  spliced shapes probed live were all dropped, rejected, or unperceived, so the plugin
  intentionally leaves the placeholder note there (see [ADAPTATION.md](ADAPTATION.md)).

Earlier verification (OpenCode 2.0.26 / 2.4.3):

- **Fail-closed on incapable models**: `read` on `demo.wav` in a session running claude-haiku
  produces the model-facing rejection naming the actual running model and the mime type.
  Verified via REST-driven session against an isolated `opencode serve`.
- **Attach on capable models**: `read` on `demo.mp4` in a session running a video-capable model
  completes with `[{text "Video read successfully"}, {file data:video/mp4;…}]` — real media bytes
  in the tool result, exactly like native image reads.
- **Raw-body delivery through OpenCode Go** (`opencode-go/mimo-v2.6-flash`, the route whose
  typed layer refuses audio/video outright): `read` on a WAV of spoken dialogue returned a
  correct transcription — *"It's speech… 'Hello friend, welcome to our dubbing game'"* — and
  `read` on a 2.1 MB MP4 returned a detailed description of the actual footage (correctly
  identifying the Sintel trailer's blizzard opening, monochrome palette, and the woman with
  the staff). Both were delivered as `input_audio` / `video_url` parts spliced into the raw
  request body at the `http.request` hook, after the typed layer had refused them.

Known limitations (inherent to inline attachment, no transcoding involved):

- Media larger than `maxBytes` is refused with an explicit error whose text directs the agent
  to compress it with FFmpeg (MP4 for video, MP3 for audio) and read the compressed file.
- **Containers matter more than codecs on OpenCode Go — and MKV/WebM are handled
  automatically.** Verified live against `opencode-go/mimo-v2.6-flash`: AV1, VP9, Opus,
  FLAC, M4A, MP3 and WAV are all genuinely *perceived* by the model (speech transcribed,
  scenes described correctly), but the video *container* must be MP4/WMV/MOV/AVI — MKV and
  WebM are rejected by the gateway with `invalid video format, only mp4/wmv/mov/avi are
  supported`. On such routes the plugin therefore **remuxes MKV/WebM to MP4 before
  delivery**: stream copy whenever the codecs fit (AV1, VP9, Opus all do), audio-only
  transcode to rescue Vorbis (common in WebM), full transcode as a last resort — and a
  clear actionable error if FFmpeg cannot do it. That is also why the FFmpeg guidance
  targets MP4 for compressed video.
- **Provider protocol ≠ catalog claim — the plugin self-heals and delivers anyway.**
  Capabilities come from models.dev and are modality-level; they say nothing about a given
  *transport*. Verified live across every transport available on the test machine: OpenCode Go
  (glm-5.3-flash video, space-bunny video, mimo-v2.6-flash audio) and OpenRouter
  (google/gemini-2.5-flash video) all carry models whose catalog advertises audio/video input,
  yet each **rejects the typed media part at OpenCode's own OpenAI-chat protocol lowering**
  with `provider.invalid-request: OpenAI Chat does not support media type audio/wave|video/mp4`.
  That is a limit of the typed layer, not of the model — so the plugin routes around it: for
  chat-shaped transports (detected from the catalog's transport `package`) and for any route
  with a learned refusal, the read result carries a note and the media is spliced into the raw
  request body at the `http.request` hook (`input_audio` / `video_url`), which the OpenCode Go
  gateway forwards — verified live. Since v2.5.x, core dispatch additionally strips typed
  media parts on every api except `generate-content`/`interactions`, and Responses models on
  OpenCode Go ride the WebSocket transport whose frames never pass through `http.request`;
  delivery therefore also splices Responses bodies at the `experimental.ws.send` hook (see
  [ADAPTATION.md](ADAPTATION.md)). When a refusal is learned anyway (first attempt on an
  unknown route), the retry is vetoed, the un-deliverable typed media is stripped from
  subsequent *outgoing* requests so the session keeps working, and later reads deliver via
  injection. Set `"inject": false` to fall back to conservative upfront refusals instead.
  Routes whose protocol carries media natively (e.g. a native Google provider) keep the typed
  path. Point gap-fix feedback to [issues](https://github.com/hhhhhhh520/opencode-oc-media/issues).
- Very old OpenCode builds (pre-V2 plugin API) aren't supported; the plugin disables itself
  with a warning if it can't find the native `read` tool.

## Local development

```sh
bun install
bun test          # unit+integration suites (decision matrix, description, wrapper flows…)
bun run typecheck # tsc --noEmit
```

**Checking it live.** Point a test project at your checkout:

```jsonc
// <test-dir>/opencode.jsonc
{ "plugins": ["/path/to/opencode-oc-media"] }
```

Then `opencode run` in that directory. Two caveats learned the hard way:

- **Plugin sources hot-reload on edit** on current OpenCode (watch for `loading plugin` in
  the log). If a fresh session still behaves like the old build, restart the background
  service (`opencode service restart`) and start a new session — that combination is
  authoritative.
- The package's root `index.ts` barrel is required: OpenCode's loader resolves local directory
  plugins through root file candidates (`server`, then `index`) and ignores the `package.json`
  `exports` map for directory sources — a plugin directory without a root `index` fails to
  resolve silently.

Architecture notes live in [AGENTS.md](AGENTS.md).

If a new OpenCode release breaks media delivery before this plugin is adapted,
[ADAPTATION.md](ADAPTATION.md) explains the mechanism and gives a step-by-step
adaptation playbook — written so you (or your AI) can fix it without waiting
for maintainers.
