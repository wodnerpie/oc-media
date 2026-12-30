import { execFile } from "node:child_process"
import { lookup as dns } from "node:dns/promises"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { get as http } from "node:http"
import { get as https } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import ipaddr from "ipaddr.js"
import { lookup } from "mime-types"
import type { MediaCapabilities } from "./capabilities.ts"
import { hasMediaSignature } from "./media-read.ts"
import { ffmpegPath, remuxToMp4, shouldRemux } from "./remux.ts"

export type Source = { path: string; start?: number; end?: number }
type Inputs = Pick<MediaCapabilities, "audio" | "video">

export function directDefinition({ audio, video }: Inputs) {
  if (!audio && !video) return
  const kinds = [audio && "audio", video && "video"].filter(Boolean).join(" and ")
  return {
    description: `Read ${kinds} directly from a local path or public HTTP(S) media URL.` +
      (video ? " To clip video, supply both start and end in seconds." : ""),
    input: {
      type: "object", required: ["path"], additionalProperties: false,
      properties: {
        path: { type: "string" },
        ...(video ? { start: { type: "number", minimum: 0 }, end: { type: "number", exclusiveMinimum: 0 } } : {}),
      },
    },
  }
}

export function checkSource({ start, end }: Source, caps: Inputs, mime?: string) {
  if (!caps.audio && !caps.video) throw new Error("No direct media inputs available for this model.")
  if (mime && !(mime.startsWith("audio/") && caps.audio || mime.startsWith("video/") && caps.video)) {
    throw new Error(`Unsupported direct media input: ${mime}.`)
  }
  if (start === undefined && end === undefined) return
  if (!caps.video || mime?.startsWith("audio/") || start === undefined || end === undefined ||
      !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
    throw new Error("Clips require video and both timestamps in seconds: 0 <= start < end.")
  }
}

export function publicAddress(address: string) {
  return ipaddr.process(address).range() === "unicast"
}

// Pin the validated address for each hop, preserving the original TLS hostname.
export async function download(source: Source, caps: Inputs, limit: number, signal: AbortSignal) {
  let url = new URL(source.path)
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
  for (let hop = 0; hop <= 5; hop++) {
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Expected a public HTTP(S) media URL.")
    const host = url.hostname.replace(/^\[|\]$/g, "")
    const addresses = await dns(host, { all: true })
    if (!addresses.length || !addresses.every(a => publicAddress(a.address))) throw new Error("Only public media hosts are allowed.")
    const pin = addresses.find(a => a.family === 4) ?? addresses[0]!
    const get = url.protocol === "https:" ? https : http
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      get(url, {
        agent: false, signal: timeout, family: pin.family,
        lookup: (_, options, cb) => options.all ? cb(null, [pin]) : cb(null, pin.address, pin.family),
      }, resolve).once("error", reject)
    })
    try {
      const status = response.statusCode ?? 0
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        url = new URL(response.headers.location, url)
        continue
      }
      if (status !== 200) throw new Error(`Media download failed (HTTP ${status}).`)
      const type = response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase()
      const mime = type && type !== "application/octet-stream" ? type : lookup(url.pathname) || "unknown"
      checkSource(source, caps, mime)
      const chunks: Buffer[] = []
      let size = 0
      if (Number(response.headers["content-length"]) > limit) throw new Error(`Download exceeds ${limit} bytes.`)
      for await (const chunk of response) {
        size += chunk.length
        if (size > limit) throw new Error(`Download exceeds ${limit} bytes.`)
        chunks.push(chunk)
      }
      return { bytes: Buffer.concat(chunks), mime }
    } finally {
      response.destroy()
    }
  }
  throw new Error("Too many redirects.")
}

export async function prepareMedia(bytes: Buffer, mime: string, source: Source, inject: boolean, limit: number, signal: AbortSignal) {
  if (!hasMediaSignature(bytes)) throw new Error("Unrecognized media content. Supply a direct media file.")
  if (source.start === undefined && !(inject && shouldRemux(mime))) {
    if (bytes.length > limit) throw new Error(`Media exceeds ${limit} bytes.`)
    return { bytes, mime }
  }
  const dir = await mkdtemp(join(tmpdir(), "oc-media-direct-"))
  try {
    const file = join(dir, "source")
    await writeFile(file, bytes, { mode: 0o600, signal })
    if (source.start === undefined) {
      const result = await remuxToMp4(file)
      if (!result.ok) throw new Error(result.reason)
      bytes = result.bytes
    } else {
      const ffmpeg = await ffmpegPath()
      if (!ffmpeg) throw new Error("Install FFmpeg to clip video.")
      const out = join(dir, "clip.mp4")
      await promisify(execFile)(ffmpeg, [
        "-nostdin", "-v", "error", "-protocol_whitelist", "file", "-ss", String(source.start),
        "-i", file, "-t", String(source.end! - source.start), "-map", "0:v:0", "-map", "0:a?",
        "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", "-movflags", "+faststart",
        "-abort_on", "empty_output", out,
      ], { signal, timeout: 180_000, windowsHide: true })
      bytes = await readFile(out)
    }
    if (!bytes.length || bytes.length > limit) throw new Error(`Output must be between 1 and ${limit} bytes. Try a shorter interval.`)
    return { bytes, mime: "video/mp4" }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
