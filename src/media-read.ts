import { Schema } from "effect"
import { open, readFile, stat } from "node:fs/promises"
import { basename } from "node:path"
import { pathToFileURL } from "node:url"

/**
 * Turn a media file on disk into the exact result shape the native Read tool
 * produces for images and PDFs (`ReadTool.MediaContent` on OpenCode v2.4+, or
 * the legacy `type: "file"` shape on earlier releases), so schema validation,
 * persistence, `toolFileMedia` lowering, and capability-based stripping all
 * behave identically downstream.
 *
 * The returned content is `[acknowledgement text, file part]`; the model
 * receives the file part as inline media (data URL), while `output` matches
 * the host OpenCode's native `read` output schema.
 */

export type MediaOutputFormat = "media" | "file"

export interface TextContentLike {
  readonly type: "text"
  readonly text: string
}

export interface FileContentLike {
  readonly type: "file"
  readonly uri: string
  readonly mime: string
  readonly name?: string
}

export interface MediaOutputLike {
  readonly type: "media"
  readonly uri: string
  readonly name: string
  readonly mime: string
}

export interface LegacyFileOutputLike {
  readonly type: "file"
  readonly uri: string
  readonly name: string
  readonly content: string
  readonly encoding: "base64"
  readonly mime: string
}

export type ReadMediaOutput = MediaOutputLike | LegacyFileOutputLike

export interface MediaResult {
  readonly output: ReadMediaOutput
  readonly content: readonly [TextContentLike, FileContentLike]
  readonly metadata: { readonly truncated: false }
  /** Raw base64 payload (used by raw-body stash delivery, not stored in v2.4+ `output`). */
  readonly base64: string
  /** Binary size of the file (not the base64 length). */
  readonly sizeBytes: number
}

const SAMPLE_MEDIA_OUTPUT: MediaOutputLike = {
  type: "media",
  uri: "file:///probe.mp4",
  name: "probe.mp4",
  mime: "video/mp4",
}

const SAMPLE_LEGACY_FILE_OUTPUT: LegacyFileOutputLike = {
  type: "file",
  uri: "file:///probe.mp4",
  name: "probe.mp4",
  content: "",
  encoding: "base64",
  mime: "video/mp4",
}

function schemaAccepts(schema: unknown, candidate: unknown): boolean {
  if (schema === null || (typeof schema !== "object" && typeof schema !== "function")) return false
  try {
    if (Schema.isSchema(schema)) {
      return Schema.is(schema as Schema.Top)(candidate)
    }
    const standard = (schema as { readonly "~standard"?: { readonly validate?: (value: unknown) => unknown } })["~standard"]
    if (typeof standard?.validate === "function") {
      const result = standard.validate(candidate)
      if (result !== null && typeof result === "object" && !(result instanceof Promise)) {
        return !("issues" in result && (result as { issues?: unknown }).issues !== undefined)
      }
    }
  } catch {
    return false
  }
  return false
}

/**
 * Fallback discriminator scan for cross-instance Effect schemas (whose private
 * TypeId Symbol differs from the plugin's bundled `effect` copy) and plain JSON
 * Schemas (`anyOf` / `oneOf`). Collects literal `"type"` values declared by
 * union members.
 */
function collectTypeLiterals(node: unknown, seen: Set<unknown>, out: Set<string>): void {
  if (node === null || (typeof node !== "object" && typeof node !== "function") || seen.has(node)) return
  seen.add(node)
  const record = node as Record<string, unknown>

  // Effect Schema wrapper -> descend into its AST
  if ("ast" in record && record.ast !== undefined) {
    collectTypeLiterals(record.ast, seen, out)
  }

  // Effect Schema v3/v4 struct propertySignatures: [{ name: "type", type: { _tag: "Literal", literal: "media" | "file" } }]
  if (Array.isArray(record.propertySignatures)) {
    for (const sig of record.propertySignatures) {
      if (sig === null || typeof sig !== "object") continue
      const prop = sig as { name?: unknown; type?: { _tag?: unknown; literal?: unknown } }
      if (prop.name === "type" && prop.type?._tag === "Literal" && typeof prop.type.literal === "string") {
        out.add(prop.type.literal)
      }
    }
  }

  // JSON Schema object: { properties: { type: { const: "media" | "file" } } }
  if (record.properties !== null && typeof record.properties === "object") {
    const typeProp = (record.properties as Record<string, unknown>).type
    if (typeProp !== null && typeof typeProp === "object") {
      const lit = (typeProp as { const?: unknown; enum?: unknown }).const
      if (typeof lit === "string") out.add(lit)
      const enums = (typeProp as { enum?: unknown }).enum
      if (Array.isArray(enums)) {
        for (const item of enums) if (typeof item === "string") out.add(item)
      }
    }
  }

  for (const key of ["types", "anyOf", "oneOf", "members"] as const) {
    const branch = record[key]
    if (Array.isArray(branch)) {
      for (const child of branch) collectTypeLiterals(child, seen, out)
    }
  }
}

/**
 * Probe the host OpenCode's native `read` tool output schema so one plugin
 * build works on both OpenCode v2.4+ (`type: "media"`) and earlier V2 releases
 * (`type: "file"`). Uses public schema validation first (`Schema.is` / Standard
 * Schema), then falls back to inspecting union `"type"` literals across module
 * boundaries (different `effect` copies or JSON Schema). Defaults to `"media"`.
 */
export function detectMediaOutputFormat(outputSchema: unknown): MediaOutputFormat {
  if (schemaAccepts(outputSchema, SAMPLE_MEDIA_OUTPUT)) return "media"
  if (schemaAccepts(outputSchema, SAMPLE_LEGACY_FILE_OUTPUT)) return "file"
  const literals = new Set<string>()
  collectTypeLiterals(outputSchema, new Set(), literals)
  if (literals.has("media")) return "media"
  if (literals.has("file")) return "file"
  return "media"
}

export async function readMediaFile(
  absolute: string,
  displayPath: string,
  mime: string,
  outputFormat: MediaOutputFormat = "media",
): Promise<MediaResult> {
  const bytes = await readFile(absolute)
  return mediaResultFromBytes(bytes, absolute, displayPath, mime, outputFormat)
}

/** The same result shape, from bytes already in memory (e.g. after a remux). */
export function mediaResultFromBytes(
  bytes: Buffer,
  absolute: string,
  displayPath: string,
  mime: string,
  outputFormat: MediaOutputFormat = "media",
): MediaResult {
  const base64 = bytes.toString("base64")
  const uri = pathToFileURL(absolute).href
  const name = basename(absolute)
  const output: ReadMediaOutput =
    outputFormat === "file"
      ? { type: "file", uri, name, content: base64, encoding: "base64", mime }
      : { type: "media", uri, name, mime }

  return {
    output,
    content: [
      { type: "text", text: mime.startsWith("audio/") ? "Audio read successfully" : "Video read successfully" },
      { type: "file", uri: `data:${mime};base64,${base64}`, mime, name: displayPath },
    ],
    metadata: { truncated: false },
    base64,
    sizeBytes: bytes.byteLength,
  }
}

/** Does this target resolve to a regular file, and how big is it? */
export async function statFile(
  absolute: string,
): Promise<{ exists: true; sizeBytes: number } | { exists: false; sizeBytes: null }> {
  try {
    const info = await stat(absolute)
    if (!info.isFile()) return { exists: false, sizeBytes: null }
    return { exists: true, sizeBytes: info.size }
  } catch {
    return { exists: false, sizeBytes: null }
  }
}

/**
 * A media extension is not proof of media content: `mime-types` maps `.ts`
 * to `video/mp2t`, yet a `.ts` file is usually TypeScript source. Only files
 * whose content actually looks like media are routed to the media path;
 * everything else stays with the native read (which reads text as text).
 *
 * "Looks like media" is the union of two rules:
 * - the native read's own binary rule — a NUL byte in the first bytes
 *   (`ReadTool`'s binary gate) — because every real media container is
 *   binary; and
 * - a known container/elementary-stream signature, which catches media
 *   that happens to be NUL-free in the probe window (e.g. a tagless MP3).
 */
export async function probeMediaContent(absolute: string, probeBytes = 1024): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(absolute, "r")
    const probe = Buffer.alloc(probeBytes)
    const { bytesRead } = await handle.read(probe, 0, probeBytes, 0)
    const bytes = probe.subarray(0, bytesRead)
    if (bytes.length === 0) return false
    if (bytes.includes(0)) return true
    return hasMediaSignature(bytes)
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => {})
  }
}

const FOURCC = ["ID3", "RIFF", "OggS", "fLaC", "FLV", "MThd", "caff", "FORM", "#!AMR", ".snd"] as const
const ISO_ATOMS = ["ftyp", "moov", "mdat", "free", "skip", "wide"] as const

/** Container and elementary-stream magic bytes (see `probeMediaContent`). */
export function hasMediaSignature(bytes: Buffer): boolean {
  const startsWith = (signature: string): boolean =>
    bytes.length >= signature.length && bytes.toString("latin1", 0, signature.length) === signature
  if (FOURCC.some(startsWith)) return true
  if (bytes.length >= 8 && (ISO_ATOMS as readonly string[]).includes(bytes.toString("latin1", 4, 8))) return true
  // Matroska / WebM EBML header.
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return true
  // MPEG audio/video elementary streams and ADTS AAC: 0xFF followed by 0xE?.
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) return true
  // MPEG transport stream: 0x47 sync bytes 188 bytes apart.
  if (bytes.length >= 189 && bytes[0] === 0x47 && bytes[188] === 0x47) return true
  // MPEG program stream.
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0xba) return true
  // ASF (WMA / WMV).
  if (bytes.length >= 4 && bytes[0] === 0x30 && bytes[1] === 0x26 && bytes[2] === 0xb2 && bytes[3] === 0x75) return true
  return false
}
