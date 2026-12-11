# Adapting oc-media to a new OpenCode core

[English](ADAPTATION.md) | [简体中文](ADAPTATION.zh-CN.md)

This document explains how oc-media delivers audio/video to models, why a new
OpenCode release can break it, and — step by step — how to diagnose and adapt
it when that happens. It is written so that another person (or their AI agent)
can do the adaptation without waiting for maintainers.

## How it works

```
read(file.mp4)
  │
  ├─ non-media / opted-out ───────────────► native read (unchanged)
  │
  ├─ capability gate (models.dev catalog: does this model declare audio/video?)
  │     ├─ no data ─► fail closed ("capabilities unknown")
  │     ├─ declared no ─► precise rejection naming file/modality/model
  │     └─ declared yes ─► continue
  │
  ├─ delivery decision (transport package from the catalog)
  │     ├─ Google packages (generate-content / interactions)
  │     │     └─► typed path: return a native-shaped media result,
  │     │         core dispatch lowers it into provider media parts
  │     └─ every other declared route
  │           └─► injection path: return a plain-text note
  │               "[media attached: … #token]" and stash the bytes
  │               (session-bound) for splicing into the raw request
  │
  └─ at dispatch time the stash is spliced into the outgoing request:
        · Chat bodies  (body.messages): input_audio / video_url parts
        · Responses bodies (body.input): input_audio / input_video parts
          in a synthetic user item after the tool-result group
        · via the http.request hook, or the experimental.ws.send hook
          when the model rides the WebSocket transport
```

Three invariants are load-bearing (see AGENTS.md for the full list):

1. **The capability gate is never bypassed.** Injection only fires for
   modalities the dispatching model declares in the catalog. The plugin
   exists to carry media *past protocol adapters*, not to make incapable
   models capable.
2. **Transport eligibility comes from catalog fields** (the transport
   `package`), never from a hardcoded model list.
3. **Stash entries are session-owned** and keyed by an unguessable token
   embedded in the note text. Never relax this to filename matching.

## Why versions break it

The plugin hooks internal behaviours that are not stable public API. Every
core change in one of these surfaces can break delivery:

| Core surface | What changed historically |
|---|---|
| `ReadTool` output schema | v2.4: results validated as `{type:"media",uri,mime,name}` instead of `{type:"file",…,content,encoding}` — adapted by auto-detecting the schema (`detectMediaOutputFormat`) |
| Outbound body compression | v2.4+: large JSON requests sent `Content-Encoding: gzip`; the injection hook must decode, splice, and re-encode with the same contract |
| Core dispatch stripping | v2.5.x: typed audio/video parts are stripped unless the model api is `generate-content` or `interactions` (`AUDIO_VIDEO_APIS` in `SessionModelRequest.unsupportedMedia`), even when the model declares the modality |
| Transport selection | Responses models on some gateways moved to the stateful WebSocket transport; the `http.request` hook never sees those requests — delivery must move to `experimental.ws.send` frames |
| Native read media ingest | v2.5.x: native read ingests audio/video itself and *succeeds* on external paths, bypassing the plugin's stash path if its result is returned directly |
| Catalog shapes | `Model.Info.capabilities.input` (strings today) and the `package` field semantics are the plugin's only source of truth; renames/reformats there silently flip decisions |

## Diagnose by symptom

Reproduce first with a short clip (a few seconds is enough) on each route you
care about: a typed-safe route (Google), a Responses route, and a Chat route;
media inside and outside the worktree; audio and video.

Watch the plugin at work by grepping OpenCode's log for `[oc-media]` lines
(temporary debug logging at the decision points below makes this much
faster — add it, reproduce, then remove it before committing):

| Symptom | Broken link | Where to look |
|---|---|---|
| Tool result shows `Video read successfully` followed by `ERROR: Cannot read … (this model does not support video input)` | Typed media reached core dispatch and was stripped | `unsupportedMedia` in core `session/model-request.ts`: capability list **and** the api allowlist. Then check the plugin's delivery decision: was the route classified typed-safe? |
| Tool result is the plugin's own `… does not support audio/video input (mime type: …)` | Plugin capability gate said no | `capabilities.ts` derivation vs the live `ctx.model.list()` shape: are `capabilities.input` entries still strings? Does `findModel` still match? |
| Tool result is `… capabilities … are unknown …` | Model not found in the plugin's catalog snapshot, or input list missing | `capability-cache.ts` snapshot; catalog refresh timing |
| Tool result is just `[media attached: … #token]` and the model says it cannot see/hear anything | Injection never matched the outgoing body/frame | Hook fired? Stash size at hook time? Body shape (`messages` vs `input` vs other)? Stash lookup (session id, token)? Compression decode? Log body top-level keys and injected count |
| No hook logs at all on a Responses model | The request never traverses `http.request` | Transport is WebSocket: implement/verify the `experimental.ws.send` splice instead |
| Schema validation errors mentioning `media`/`file` output types | `ReadTool` output schema changed again | Re-run the output-format detection against the new schema in `media-read.ts` |
| Works for internal files, fails for files outside the worktree (or vice versa) | External-directory dance in `executor.ts` | Native read result handling: does native now succeed/fail differently than the plugin assumes? |
| Works on one gateway, not another (same model) | Gateway validates/translates content parts differently | Capture the outgoing body keys (never log media bytes) and compare accepted part shapes per gateway; learned transport refusals in `transport-refusals.ts` should eventually route around a rejecting gateway |

## Adaptation playbook

1. **Pin the versions.** Record OpenCode version (last working vs first
   broken) and plugin commit. Reproduce with a 6-second clip; keep the clip
   outside the worktree (temp dir) *and* inside it — the paths differ.
2. **Diff the core.** Clone the two release tags
   (`git clone --depth 1 --branch <tag> --filter=blob:none --sparse`) and
   diff the files that matter:
   - `packages/core/src/session/model-request.ts` (dispatch stripping, hooks order)
   - `packages/core/src/tool/plugin/read.ts` and `read-filesystem.ts` (native read, output schema, media ingest)
   - `packages/core/src/plugin/hooks.ts` and `packages/plugin/src/effect/session.ts` (hook kinds, scoping, `has`/`trigger` rules)
   - `packages/core/src/model.ts` (catalog `Info` shape: `capabilities.input`, `package`, `api`)
3. **Instrument, don't guess.** Temporary `Effect.logWarning` lines at:
   the delivery decision (model, package, result), hook entry (stash size),
   and after splicing (body top-level keys, injected count). Reproduce, read
   the log, then remove the debug lines — keep only permanent warnings for
   “stash present but nothing matched”.
4. **Fix at the seam, minimally.** Match the new core behaviour at exactly
   one seam (schema detection, body decode/encode, delivery classification,
   body-shape splicing, hook choice). Preserve the invariants above; derive
   from catalog fields, never hardcode models.
5. **Verify.** `bun run typecheck` and `bun test` (note: on Windows the
   `imports.test.ts` path-space failure is pre-existing when the checkout
   path contains a space — run from a spaceless path or accept that one
   failure). Then live-verify the matrix: Google typed route, Responses
   route, Chat route × audio/video × internal/external path. The plugin
   hot-reloads on file edits (watch for `loading plugin` in the log);
   if hooks seem stale, restart the service and start a fresh session.
6. **Ship it.** Commit with the core change named in the message (e.g.
   “adapt to v2.5.x core stripping”), update the version-support notes in
   the README, and open a PR against the branch you are maintaining.

## Known limitation: Messages-shaped routes

On the OpenCode Go messages route (e.g. `qwen3.8-flash`), five spliced shapes
were probed live (2026-12): sibling/nested `video_url`, sibling/nested image
blocks, and a nested document block. Results were, respectively, a gateway
parameter error, a silent drop, an upstream "illegal image format" error, a
DashScope file upload the model still could not perceive, and a PDF
text-extraction failure. The gateway translator does not deliver perceivable
video on this route in any shape we probed, so the plugin deliberately does
not splice into `tool_result` blocks there — the model receives the honest
`[media attached: …]` placeholder instead of an error or a guess. Revisit
this if the gateway starts forwarding a shape the upstream model consumes.

## Version support notes

| OpenCode core | Plugin state |
|---|---|
| pre-v2.4 (file output schema) | Supported via schema auto-detection |
| v2.4.x | Supported (schema detection + compressed-body injection) |
| v2.5.x | Supported (typed-safe Google packages; injection for all other declared routes over HTTP and WebSocket frames; external native-av fall-through) |
| pre-V2 plugin API | Not supported — the plugin is Effect-form V2 only and disables itself with a warning |

When in doubt, freeze a known-good pair (core version + plugin commit) and
upgrade them together, after adapting.
