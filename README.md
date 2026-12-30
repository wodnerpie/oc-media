# oc-media

OpenCode V2 plugin for direct media input, optional video analysis through Codex,
and installation checks. OpenCode's built-in `read` still handles ordinary files.

## Install

For this development version, point `opencode.json(c)` at the checkout after
running `bun install`. For a published version, use `oc-media@latest` in place
of the local path.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "E:/path/to/oc-media",
      "options": {
        "codexVideo": "low", // omit to disable delegated analysis
        "codexTimeoutSeconds": 900,
        "maxBytes": 20971520,
        "audio": true,
        "video": true,
        "inject": true,
        "matchAllClaims": true
      }
    }
  ]
}
```

Run `/reload` and ask the agent to call `oc_media_doctor`.

## `read_media`

The tool appears when the active model's OpenCode catalog entry (derived from
models.dev) declares a supported audio or video input and the transport allows
it. Unknown capabilities fail closed. Audio-only models see just `path`.

```json
{ "path": "recording.mp3" }
```

```json
{
  "path": "https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4",
  "start": 0.5,
  "end": 2
}
```

Use a local path or a direct public HTTP(S) media URL. The plugin downloads
the media, checking redirect destinations and size. Web pages, authenticated
links requiring headers, and private network hosts are unsupported.
For video, supply both timestamps in seconds or neither. FFmpeg is needed for
clipping and for converting WebM/MKV to MP4 on chat transports. No contact
sheets or frame descriptions are substituted for direct input.

`maxBytes` limits the delivered file (20 MiB by default). Downloads for clipping
allow up to 128 MiB or `maxBytes`, whichever is larger. Local files must also
fit OpenCode's native reader limit and pass its permission checks.

`audio` and `video` gate the respective features. `inject` enables session-bound
media delivery on routes that require provider-specific request parts.
`matchAllClaims` adjusts the native reader's image and PDF description.

For GPT-6.3 Astra, direct audio works through the legacy ChatGPT browser login.
ChatGPT token sharing does not accept direct audio. Neither subscription route
provides direct video input to Astra.

## `analyze_video`

Enable with `codexVideo` and `video: true`. This tool runs a separate, ephemeral
Codex CLI agent using GPT-6.3 Astra. It sends a copy of the approved local MP4
or WebM and the instructions to OpenAI under **Codex's own ChatGPT login**.
It checks usage first and reports exhausted or unavailable quota as an error.

```json
{
  "path": "demo.mp4",
  "instructions": "Inspect 5–12 seconds. Return JSON with timestamps, visible UI changes and exact dialogue.",
  "reasoning": "medium",
  "verbose": true
}
```

`reasoning` overrides `codexVideo` for one run: `low`, `medium`, `high`,
`xhigh` or `max`. By default the result is only Codex's final answer.
`verbose: true` adds elapsed times, tool names, inspection parameters and
statuses from CLI events. Elapsed time includes network and processing delays.
The trace excludes private reasoning, raw media and upload references.

Codex runs read-only with shell disabled and a 15-minute default timeout
(`codexTimeoutSeconds` overrides it). Longer prompts or higher reasoning efforts
can take several minutes; a timeout error reports the budget and captured CLI
diagnostics, and other failures include the exit status and stderr detail.
A successful answer requires completed `video_understanding.get_metadata` and
`video_view` calls. Install a recent Codex CLI, run `codex login`, and make sure
`codex` is on PATH or set `OC_MEDIA_CODEX_PATH` to the native executable.
Tested with 0.177.4; 0.169.0 rejected Astra.

## `oc_media_doctor`

Takes no arguments. Reports plugin and OpenCode versions, the active model and
transport, direct input visibility, options, temporary storage, FFmpeg, Codex
login, quota, Astra inventory and video connector availability. It uses status
and inventory requests without launching an inference turn or uploading media.
Successful checks do not guarantee that a provider will accept a particular file.

## Development

```sh
bun install
bun test --timeout 20000
bun run typecheck
```

Use `opencode run --standalone` to check a local build in an isolated service.
Keep the root `index.ts` entry point for OpenCode's directory plugin loader.
