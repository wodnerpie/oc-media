/**
 * oc-media — an OpenCode V2 plugin (Effect form, the same shape the internal
 * core tool plugins use so registrations bind through the canonical registry
 * machinery).
 *
 * Register media tools separately. Native read authorizes local files;
 * per-dispatch hooks narrow direct inputs to the current model and transport.
 */
import { Effect, Result, Schema, Stream } from "effect"
import { Tool } from "@opencode/schema/tool"
import { analyzeVideo, efforts } from "./codex-video.ts"
import { mediaResultFromBytes, statFile } from "./media-read.ts"
import { checkSource, directDefinition, download, prepareMedia } from "./direct.ts"
import { doctor } from "./doctor.ts"
import { lookup, extension } from "mime-types"
import { resolveWorkspacePath } from "./paths.ts"
import path from "node:path"
import { Plugin } from "@opencode/plugin/effect"
import { CapabilityCache } from "./capability-cache.ts"
import { stashedResult } from "./executor.ts"
import { describeReadTool, MEDIA_GUIDANCE_MARK } from "./describe.ts"
import { injectMediaIntoChatBody, isChatShapedPackage, MediaStash } from "./injection.ts"
import { resolveOptions } from "./options.ts"
import { injectResponses, RESPONSES_PACKAGE } from "./responses.ts"
import { TransportRefusals, sanitizeRefusedMedia } from "./transport-refusals.ts"
import { type MediaModality, type ModelInfoLike, type ModelRefLike } from "./capabilities.ts"

const MAX_TRACKED_SESSIONS = 512
const HOOK_KINDS = ["context", "generate", "compaction"] as const
const REFUSALS_STORAGE_KEY = "transport-refusals"
const MAX_INJECTED_PARTS = 8

export default Plugin.define({
  id: "oc-media",
  effect: (ctx) =>
    Effect.gen(function* () {
      const options = resolveOptions(ctx.options)
      const directory = ctx.location.directory

      // ---- Learned transport refusals --------------------------------------
      // Persisted so a restart doesn't have to re-learn (and re-poison) on the
      // first attempt again.
      const refusals = new TransportRefusals()
      const storedRefusals = yield* Effect.result(ctx.storage.get(REFUSALS_STORAGE_KEY))
      if (Result.isSuccess(storedRefusals) && Array.isArray(storedRefusals.success)) {
        refusals.restore(storedRefusals.success.filter((item): item is string => typeof item === "string"))
      }
      const persistRefusals = ctx.storage.set(REFUSALS_STORAGE_KEY, refusals.list() as string[]).pipe(
        Effect.ignore({ message: "[oc-media] failed to persist transport refusals" }),
      )

      // ---- Model tracking (session -> current model ref) -----------------
      // The session hooks run immediately before every model dispatch, so the
      // map is fresh for any tool call issued in the same agent loop.
      const sessionModels = new Map<string, ModelRefLike>()
      const trackSession = (sessionID: string, ref: ModelRefLike): void => {
        if (sessionModels.size >= MAX_TRACKED_SESSIONS) {
          const oldest = sessionModels.keys().next()
          if (!oldest.done) sessionModels.delete(oldest.value)
        }
        sessionModels.set(sessionID, ref)
      }

      const capabilities = new CapabilityCache(
        Effect.suspend(() =>
          ctx.model.list().pipe(Effect.map((listing) => listing.data as readonly ModelInfoLike[])),
        ),
        60_000,
      )
      // Media bytes captured for raw-body delivery, keyed by the session-bound
      // hash of the note text that stands in for them in the conversation
      // (see injection.ts): entries belong to the reading session only.
      const mediaStash = new MediaStash()
      const route = (ref: ModelRefLike | undefined) => Effect.gen(function* () {
        const caps = yield* capabilities.forEffect(ref)
        const pkg = yield* capabilities.packageForEffect(ref)
        let method: string | undefined
        if (ref?.providerID === "openai" && (caps.audio || caps.video)) {
          const connection = yield* ctx.integration.connection.active("openai")
          if (connection) {
            const credential = yield* Effect.result(ctx.integration.connection.resolve(connection))
            if (Result.isSuccess(credential) && credential.success?.type === "oauth") method = credential.success.methodID
          }
        }
        const responses = pkg === RESPONSES_PACKAGE
        const raw = responses || isChatShapedPackage(pkg)
        const available = (kind: MediaModality) => !!ref && caps.known && caps[kind] === true && options[kind] &&
          method !== "chatgpt-token-sharing" && (options.inject || !(raw || refusals.isRefused(ref, kind)))
        return {
          ...caps, audio: available("audio"), video: !responses && available("video"), pkg, method,
          inject: (kind: MediaModality) => options.inject && (raw || !!ref && refusals.isRefused(ref, kind)),
          catalog: `audio=${caps.audio}, video=${caps.video}`,
        }
      })

      // Re-register against the current native reader on every registry replay.
      const failure = (error: unknown) => new Tool.Error({ message: error instanceof Error ? error.message : String(error) })
      let baseDescription: string | undefined

      yield* ctx.tool
        .transform((editor) => {
          const current = editor.get("read")
          if (!editor.get("oc_media_doctor")) editor.add({
            name: "oc_media_doctor",
            description: "Check oc-media configuration, direct inputs, Codex login, quota, Astra, video tools and FFmpeg without inference.",
            input: Schema.Struct({}),
            options: { codemode: false },
            execute: (_, context) => Effect.gen(function* () {
              const ref = sessionModels.get(context.sessionID)
              const info = yield* route(ref)
              const details = [
                `Native read: ${current ? "available" : "missing"}; session hook: ${ref ? "active" : "unconfirmed"}`,
                `Model: ${ref ? `${ref.providerID}/${ref.id}` : "unknown"}; catalog: ${info.catalog}`,
                `Transport: ${info.pkg ?? "unknown"} ${info.method ?? ""}`,
                `read_media: ${directDefinition(info)?.description ?? "hidden"}; analyze_video: ${options.video && options.codexVideo ? `${options.codexVideo} (${options.codexTimeoutSeconds}s timeout)` : "disabled (set codexVideo to low to enable)"}`,
              ]
              return { content: yield* Effect.tryPromise({ try: signal => doctor(ctx.app.version, ctx.options, details, signal), catch: failure }) }
            }),
          })
          if (!current) return
          baseDescription ??= current.description
          const native = current.execute
          if (!editor.get("read_media")) editor.add({
            name: "read_media",
            description: "Read a supported media file.",
            input: Schema.Struct({ path: Schema.String, start: Schema.optional(Schema.Number), end: Schema.optional(Schema.Number) }),
            options: { codemode: false },
            execute: (source, context) => Effect.gen(function* () {
              const info = yield* route(sessionModels.get(context.sessionID))
              const remote = /^https?:\/\//i.test(source.path)
              const file = resolveWorkspacePath(source.path, directory)
              const type = remote ? undefined : lookup(path.extname(file)) || "unknown"
              yield* Effect.try({ try: () => checkSource(source, info, type), catch: failure })
              const limit = options.maxBytes
              let input
              if (remote) {
                input = yield* Effect.tryPromise({
                  try: signal => download(source, info, source.start === undefined ? limit : Math.max(limit, 128 * 1024 ** 2), signal),
                  catch: failure,
                })
              } else {
                const stat = yield* Effect.promise(() => statFile(file))
                if (stat.exists && (stat.sizeBytes === 0 || stat.sizeBytes > limit && source.start === undefined)) {
                  return yield* Effect.fail(failure(`Media size ${stat.sizeBytes} bytes must be between 1 and ${limit}.`))
                }
                const result = yield* native({ path: source.path }, context)
                const part = Array.isArray(result.content) && result.content.find(p => p.type === "file")
                if (!part || !/^data:(audio|video)\/[^;,]+;base64,/.test(part.uri)) {
                  return yield* Effect.fail(failure("Native read returned no media. Check the format and OpenCode's file size limit."))
                }
                input = { bytes: Buffer.from(part.uri.slice(part.uri.indexOf(",") + 1), "base64"), mime: String(part.mime) }
              }
              yield* Effect.try({ try: () => checkSource(source, info, input.mime), catch: failure })
              const inject = info.inject(input.mime.startsWith("audio/") ? "audio" : "video")
              const prepared = yield* Effect.tryPromise({
                try: signal => prepareMedia(input.bytes, input.mime, source, inject, limit, signal), catch: failure,
              })
              const name = remote || source.start !== undefined ? `media.${extension(prepared.mime) || "bin"}` : path.basename(file)
              const media = mediaResultFromBytes(prepared.bytes, remote ? name : file, name, prepared.mime)
              if (!inject) return { content: media.content }
              const { content, metadata } = stashedResult(media, name, context.sessionID, mediaStash)
              return { content, metadata }
            }),
          })
          const defaultEffort = options.codexVideo
          if (options.video && defaultEffort && !editor.get("analyze_video")) {
            editor.add({
              name: "analyze_video",
              description: `Ask a separate Codex Astra agent to inspect a local MP4 or WebM. Specify questions, time ranges and output format in instructions. Reasoning defaults to ${defaultEffort}. Set verbose for a timed tool trace.`,
              input: Schema.Struct({
                path: Schema.String,
                instructions: Schema.String,
                verbose: Schema.optional(Schema.Boolean),
                reasoning: Schema.optional(Schema.Literals(efforts)),
              }),
              options: { codemode: false },
              execute: ({ path: file, instructions: prompt, reasoning, verbose }, context) => Effect.gen(function* () {
                if (!/\.(mp4|webm)$/i.test(file) || !prompt.trim()) {
                  return yield* Effect.fail(new Tool.Error({ message: "Provide an MP4 or WebM path and a nonempty analysis prompt." }))
                }
                const info = yield* Effect.promise(() => statFile(resolveWorkspacePath(file, directory)))
                if (info.exists && (info.sizeBytes === 0 || info.sizeBytes > options.maxBytes)) {
                  return yield* Effect.fail(new Tool.Error({ message: `Video size ${info.sizeBytes} bytes must be between 1 and ${options.maxBytes}.` }))
                }
                // Native read owns permission checks. Only pass its approved snapshot to Codex.
                const result = yield* native({ path: file }, context)
                const part = Array.isArray(result.content) && result.content.find(p => p.type === "file")
                const extension = /\.mp4$/i.test(file) ? "mp4" : "webm"
                const prefix = `data:video/${extension};base64,`
                if (!part || !part.uri.startsWith(prefix)) {
                  return yield* Effect.fail(new Tool.Error({ message: "Native read did not return the requested video." }))
                }
                const bytes = Buffer.from(part.uri.slice(prefix.length), "base64")
                if (!bytes.length || bytes.length > options.maxBytes) {
                  return yield* Effect.fail(new Tool.Error({ message: `Video size ${bytes.length} bytes must be between 1 and ${options.maxBytes}.` }))
                }
                const effort = reasoning ?? defaultEffort
                const content = yield* Effect.tryPromise({
                  try: signal => analyzeVideo(bytes, extension, prompt, effort, signal, verbose, options.codexTimeoutSeconds),
                  catch: error => new Tool.Error({ message: error instanceof Error ? error.message : "Codex analysis failed." }),
                })
                return { content, metadata: { reasoning: effort } }
              }),
            })
          }
        })
        .pipe(Effect.ignore({ message: "[oc-media] tool transform failed" }))

      // ---- Per-dispatch description --------------------------------------
      // The hook also performs two transport-reality corrections that the
      // catalog cannot express:
      // 1. outgoing history sanitization — media the model's transport has
      //    provably refused is replaced by a compact note in the request so
      //    an already-poisoned session can continue (history itself is never
      //    touched; this affects the outgoing call only);
      // 2. description claims — a modality refused by the transport is only
      //    dropped when raw-body delivery is unavailable; with injection
      //    enabled the media still reaches the model, so the claim stands.
      for (const kind of HOOK_KINDS) {
        yield* ctx.session
          .hook(kind, (event) =>
            Effect.gen(function* () {
              const ref = event.model
              if (ref && typeof ref.providerID === "string" && typeof ref.id === "string") {
                trackSession(event.sessionID, ref)
              }
              sanitizeRefusedMedia(event.messages, ref, refusals)
              const caps = yield* route(ref)
              if (event.tools?.read_media) {
                const definition = directDefinition(caps)
                if (!definition) delete event.tools.read_media
                else {
                  Object.assign(event.tools.read_media, definition)
                  appendSystemGuidance(event.system, `${MEDIA_GUIDANCE_MARK} use read_media. ${definition.description}`)
                }
              }
              const read = event.tools?.read
              if (!read || typeof read.description !== "string") return
              baseDescription ??= read.description
              read.description = describeReadTool(baseDescription, { ...caps, audio: false, video: false }, options)
            }),
          )
          .pipe(Effect.ignore({ message: "[oc-media] hook registration failed" }))
      }

      // ---- Raw-body media delivery -----------------------------------------
      // On chat-shaped routes the protocol adapter refuses audio/video media
      // parts before an HTTP request exists, so no hook can repair the typed
      // request. The read tool therefore returns a note (see executor.ts) and
      // this hook splices the stashed bytes into the raw JSON body as the
      // provider-native content parts gateways accept:
      //   audio → input_audio, video → video_url.
      // Only modalities the dispatching model actually declares are injected,
      // so a model switch can never smuggle media into an incapable route.
      yield* ctx.session
        .hook("http.request", (event) =>
          Effect.gen(function* () {
            const request = event.request
            if (request === null || typeof request !== "object") return
            if (request.method !== "POST" || typeof request.clone !== "function") return
            const contentType = request.headers.get("content-type") ?? ""
            if (!contentType.toLowerCase().includes("json")) return
            if (mediaStash.size() === 0) return

            const caps = yield* route(event.model)
            const allowed = new Set<MediaModality>()
            if (caps.audio === true) allowed.add("audio")
            const pkg = caps.pkg
            if (caps.video) allowed.add("video")
            if (allowed.size === 0) return

            const bodyOutcome = yield* Effect.result(
              Effect.tryPromise(() => request.clone().json() as Promise<unknown>),
            )
            if (Result.isFailure(bodyOutcome)) return
            const body = bodyOutcome.success
            if (body === null || typeof body !== "object") return
            const injected = pkg === RESPONSES_PACKAGE
              ? injectResponses(body, mediaStash, String(event.sessionID), MAX_INJECTED_PARTS)
              : injectMediaIntoChatBody(body, mediaStash, String(event.sessionID), allowed, MAX_INJECTED_PARTS)
            if (injected === 0) return

            const headers = new Headers(request.headers)
            headers.delete("content-length")
            event.request = new Request(request, { method: request.method, headers, body: JSON.stringify(body) })
          }),
        )
        .pipe(Effect.ignore({ message: "[oc-media] http.request hook registration failed" }))

      yield* ctx.session.hook("experimental.ws.send", event => Effect.gen(function* () {
        if (!mediaStash.size()) return
        const caps = yield* route(event.model)
        if (!caps.audio || caps.pkg !== RESPONSES_PACKAGE) return
        let body
        try { body = JSON.parse(event.frame) } catch { return }
        if (body?.type !== "response.create") return
        const changed = injectResponses(body, mediaStash, event.sessionID, MAX_INJECTED_PARTS)
        if (changed) event.frame = JSON.stringify(body)
      }))

      // ---- Session stash lifetime ------------------------------------------
      // Entries are owned by the session that read them (injection.ts); this
      // stream keeps ownership honest over time: a deleted session's bytes are
      // dropped immediately (cache lifetime), and a forked session inherits
      // copies of the parent's entries — its conversation legitimately
      // contains the parent's notes, same lineage rather than an unrelated
      // session. Isolation never depends on this stream: lookups verify
      // session ownership at injection regardless of event delivery.
      yield* ctx.event.subscribe().pipe(
        Stream.runForEach((event) => {
          if (event.type === "session.deleted") {
            const sessionID = String(event.data.sessionID)
            return Effect.sync(() => {
              mediaStash.deleteSession(sessionID)
              sessionModels.delete(sessionID)
            })
          }
          if (event.type === "session.forked") {
            const parentID = String(event.data.parentID)
            const forkedID = String(event.data.sessionID)
            return Effect.sync(() => mediaStash.copySession(parentID, forkedID))
          }
          return Effect.void
        }),
        Effect.ignore({ message: "[oc-media] session event stream failed" }),
        Effect.forkScoped,
      )

      // ---- Failure learning --------------------------------------------------
      // When a provider request fails because its transport cannot carry an
      // attached modality ("... does not support media type video/mp4"),
      // remember it per model so future reads refuse upfront and the outgoing
      // history gets sanitized. Retrying the identical request cannot succeed,
      // so the retry is vetoed as well.
      yield* ctx.session
        .hook("retry", (event) =>
          Effect.gen(function* () {
            const message = errorMessageOf(event.error)
            const modality = message === undefined ? null : TransportRefusals.modalityFromErrorMessage(message)
            if (modality === null) return
            const ref = event.model
            if (!ref || typeof ref.providerID !== "string" || typeof ref.id !== "string") return
            refusals.record(ref, modality)
            yield* persistRefusals
            event.decision = { retry: false }
          }),
        )
        .pipe(Effect.ignore({ message: "[oc-media] retry hook registration failed" }))

    }),
})

/**
 * Append the media guidance to the dispatch's system prompt, once. The
 * system parts array is mutable per dispatch (`SessionContext.system`), so
 * this is the strongest surface a plugin has — models plan from the system
 * prompt, not from tool descriptions alone.
 */
function appendSystemGuidance(system: unknown, text: string): void {
  if (!Array.isArray(system)) return
  const already = system.some(
    (part) =>
      part !== null &&
      typeof part === "object" &&
      typeof (part as { text?: unknown }).text === "string" &&
      (part as { text: string }).text.includes(MEDIA_GUIDANCE_MARK),
  )
  if (already) return
  system.push({ type: "text", text })
}

/**
 * Replace, in the OUTGOING request only, any tool-result media whose modality
 * the destination model's transport has provenly refused. Implemented in
 * transport-refusals.ts so the sanitization contract stays unit-tested.
 */
function errorMessageOf(error: unknown): string | undefined {
  if (typeof error === "string") return error
  if (error === null || typeof error !== "object") return undefined
  const message = (error as { message?: unknown }).message
  return typeof message === "string" ? message : undefined
}
