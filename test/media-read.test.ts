import { afterAll, describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { detectMediaOutputFormat, readMediaFile } from "../src/media-read.ts"

const dir = await mkdtemp(join(tmpdir(), "oc-media-test-"))

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe("readMediaFile", () => {
  test("audio file: native-parable result shape with data URL content", async () => {
    const bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03]) // ID3 head
    const abs = join(dir, "clip.mp3")
    await writeFile(abs, bytes)

    const result = await readMediaFile(abs, "media/clip.mp3", "audio/mpeg")

    const [text, file] = result.content
    expect(result.content).toHaveLength(2)
    expect(text).toEqual({ type: "text", text: "Audio read successfully" })
    expect(file && typeof file === "object" && "uri" in file && file.uri.startsWith("data:audio/mpeg;base64,")).toBe(true)
    expect((file as { name?: string }).name).toBe("media/clip.mp3")
    expect(result.metadata).toEqual({ truncated: false })

    // Output matches OpenCode's ReadTool.MediaContent descriptor (no inline base64 blob).
    expect(result.output.type).toBe("media")
    expect(result.output.mime).toBe("audio/mpeg")
    expect(result.output.name).toBe("clip.mp3")
    expect(result.output.uri.startsWith("file://")).toBe(true)
    expect("content" in result.output).toBe(false)
    expect("encoding" in result.output).toBe(false)

    // Same bytes ride in `base64` for raw-body stash delivery and in the content data URL.
    const stashedBytes = Buffer.from(result.base64, "base64")
    expect(Buffer.compare(Buffer.from(bytes), stashedBytes)).toBe(0)
  })

  test("video file reads with a video acknowledgement", async () => {
    const bytes = new Uint8Array([...Buffer.from("\x1aE\xdf\xa3"), ...new Uint8Array(16)]) // EBML head
    const abs = join(dir, "clip.mkv")
    await writeFile(abs, bytes)

    const result = await readMediaFile(abs, "recordings/clip.mkv", "video/x-matroska")
    const [text] = result.content
    expect((text as { text: string }).text).toBe("Video read successfully")
    expect(result.output.type).toBe("media")
    expect(result.output.mime).toBe("video/x-matroska")
    expect(result.output.name).toBe("clip.mkv")
    expect(result.output.uri.startsWith("file://")).toBe(true)
  })

  test("legacy file output format preserves base64 content and encoding for pre-v2.4 hosts", async () => {
    const bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03])
    const abs = join(dir, "legacy.mp3")
    await writeFile(abs, bytes)

    const result = await readMediaFile(abs, "media/legacy.mp3", "audio/mpeg", "file")
    expect(result.output.type).toBe("file")
    if (result.output.type === "file") {
      expect(result.output.encoding).toBe("base64")
      expect(Buffer.compare(Buffer.from(result.output.content, "base64"), Buffer.from(bytes))).toBe(0)
    }
  })

  test("read errors surface as plain Errors", async () => {
    await expect(readMediaFile(join(dir, "gone.mp4"), "gone.mp4", "video/mp4")).rejects.toBeInstanceOf(Error)
  })
})

describe("detectMediaOutputFormat", () => {
  const TextContent = Schema.Struct({ type: Schema.Literal("text"), content: Schema.String })
  const MediaContent = Schema.Struct({
    type: Schema.Literal("media"),
    mime: Schema.String,
    name: Schema.optionalKey(Schema.String),
    uri: Schema.String,
  })
  const LegacyFileContent = Schema.Struct({
    type: Schema.Literal("file"),
    uri: Schema.String,
    name: Schema.String,
    content: Schema.String,
    encoding: Schema.Literal("base64"),
    mime: Schema.String,
  })

  test("detects OpenCode v2.4+ ReadTool.MediaContent Effect schemas", () => {
    expect(detectMediaOutputFormat(Schema.Union([TextContent, MediaContent]))).toBe("media")
  })

  test("detects legacy type='file' Effect schemas for backward compatibility", () => {
    expect(detectMediaOutputFormat(Schema.Union([TextContent, LegacyFileContent]))).toBe("file")
  })

  test("supports StandardSchemaV1 validators and falls back safely to media", () => {
    const stdLegacy = {
      "~standard": {
        validate: (v: unknown) =>
          typeof v === "object" && v !== null && (v as { type?: unknown }).type === "file"
            ? { value: v }
            : { issues: [{ message: "expected file" }] },
      },
    }
    const stdThrowing = {
      "~standard": {
        validate: () => {
          throw new Error("boom")
        },
      },
    }
    expect(detectMediaOutputFormat(stdLegacy)).toBe("file")
    expect(detectMediaOutputFormat(stdThrowing)).toBe("media")
    expect(detectMediaOutputFormat(undefined)).toBe("media")
  })

  test("detects cross-instance Effect AST and JSON Schema unions", () => {
    const foreignLegacyAst = {
      ast: {
        _tag: "Union",
        types: [
          { _tag: "Objects", propertySignatures: [{ name: "type", type: { _tag: "Literal", literal: "text" } }] },
          { _tag: "Objects", propertySignatures: [{ name: "type", type: { _tag: "Literal", literal: "file" } }] },
        ],
      },
    }
    const jsonSchemaMedia = {
      anyOf: [
        { type: "object", properties: { type: { const: "text" } } },
        { type: "object", properties: { type: { const: "media" } } },
      ],
    }
    expect(detectMediaOutputFormat(foreignLegacyAst)).toBe("file")
    expect(detectMediaOutputFormat(jsonSchemaMedia)).toBe("media")
  })
})
