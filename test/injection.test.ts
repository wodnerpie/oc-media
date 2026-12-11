import { describe, expect, test } from "bun:test"
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib"
import {
  audioFormatOf,
  decodeJsonBody,
  encodeJsonBody,
  humanSize,
  injectMediaIntoChatBody,
  injectMediaIntoResponsesBody,
  isChatShapedPackage,
  isTypedSafePackage,
  MediaStash,
  mediaPartsFor,
  modalityOfStashed,
  newAttachmentToken,
  noteKeyForText,
  noteTextFor,
  type StashedMedia,
} from "../src/injection.ts"

const TOKEN_AUDIO = "aabbccddeeff00112233445566778899"
const TOKEN_VIDEO = "00112233445566778899aabbccddeeff"
const TOKEN_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const AUDIO: StashedMedia = {
  mime: "audio/wav",
  name: "media/music.wav",
  sizeBytes: 2_416_640,
  base64: "YXVkaW8=",
  sessionId: "ses_a",
  token: TOKEN_AUDIO,
}
const VIDEO: StashedMedia = {
  mime: "video/mp4",
  name: "media/gameplay.mp4",
  sizeBytes: 2_200_000,
  base64: "dmlkZW8=",
  sessionId: "ses_a",
  token: TOKEN_VIDEO,
}

const ALL: ReadonlySet<"audio" | "video"> = new Set(["audio", "video"] as const)

function stashWith(...items: StashedMedia[]): MediaStash {
  const stash = new MediaStash()
  for (const item of items) stash.put(item)
  return stash
}

describe("notes", () => {
  test("note text names the file, mime, size and attachment token", () => {
    expect(noteTextFor(AUDIO)).toBe(
      `[media attached: media/music.wav (audio/wav, 2.3 MB) #${TOKEN_AUDIO}]`,
    )
  })

  test("human sizes", () => {
    expect(humanSize(512)).toBe("512 B")
    expect(humanSize(2048)).toBe("2 KB")
    expect(humanSize(2_416_640)).toBe("2.3 MB")
  })

  test("key is stable per (session, note text) and separates both axes", () => {
    expect(noteKeyForText("x", "ses_a")).toBe(noteKeyForText("x", "ses_a"))
    expect(noteKeyForText("x", "ses_a")).not.toBe(noteKeyForText("y", "ses_a"))
    expect(noteKeyForText("x", "ses_a")).not.toBe(noteKeyForText("x", "ses_b"))
  })

  test("stash finds the media by its exact note and inside joined text", () => {
    const stash = stashWith(AUDIO)
    const note = noteTextFor(AUDIO)
    expect(stash.find(note, "ses_a")?.mime).toBe("audio/wav")
    expect(stash.find(`Audio read successfully\n${note}`, "ses_a")?.name).toBe("media/music.wav")
    expect(stash.find("nothing here", "ses_a")).toBeUndefined()
  })

  test("re-putting the same note replaces without growing the entry count", () => {
    const stash = stashWith(AUDIO)
    stash.put({ ...AUDIO, base64: "bmV3" })
    expect(stash.size()).toBe(1)
    expect(stash.find(noteTextFor(AUDIO), "ses_a")?.base64).toBe("bmV3")
  })

  test("attachment tokens are 128-bit, unique per read, and change the note", () => {
    const first = newAttachmentToken()
    const second = newAttachmentToken()
    expect(first).toMatch(/^[0-9a-f]{32}$/)
    expect(first).not.toBe(second)
    expect(noteTextFor({ ...AUDIO, token: first })).not.toBe(noteTextFor({ ...AUDIO, token: second }))
  })
})

describe("session isolation", () => {
  test("two sessions, identical names and sizes but different bytes: each retrieves only its own", () => {
    const stash = new MediaStash()
    const a: StashedMedia = { ...AUDIO, sessionId: "ses_a", token: TOKEN_AUDIO, base64: "YQ==" }
    const b: StashedMedia = { ...AUDIO, sessionId: "ses_b", token: TOKEN_B, base64: "Yg==" }
    stash.put(a)
    stash.put(b)
    expect(stash.size()).toBe(2)
    expect(stash.find(noteTextFor(a), "ses_a")?.base64).toBe("YQ==")
    expect(stash.find(noteTextFor(b), "ses_b")?.base64).toBe("Yg==")
    // exact note text from the other session, in either shape
    expect(stash.find(noteTextFor(a), "ses_b")).toBeUndefined()
    expect(stash.find(noteTextFor(b), "ses_a")).toBeUndefined()
    expect(stash.find(`joined text\n${noteTextFor(a)}`, "ses_b")).toBeUndefined()
  })

  test("byte-identical note text in two sessions maps to distinct entries", () => {
    const stash = new MediaStash()
    const a: StashedMedia = { ...AUDIO, sessionId: "ses_a", token: TOKEN_AUDIO, base64: "YQ==" }
    const b: StashedMedia = { ...a, sessionId: "ses_b", base64: "Yg==" }
    stash.put(a)
    stash.put(b)
    expect(noteTextFor(a)).toBe(noteTextFor(b))
    expect(stash.size()).toBe(2)
    expect(stash.find(noteTextFor(a), "ses_a")?.base64).toBe("YQ==")
    expect(stash.find(noteTextFor(a), "ses_b")?.base64).toBe("Yg==")
  })

  test("a deliberately crafted attachment description never retrieves another session's media", () => {
    const stash = new MediaStash()
    const a: StashedMedia = { ...AUDIO, sessionId: "ses_a", token: TOKEN_AUDIO }
    stash.put(a)
    // session B reproduces the exact note text (the crafted-description vector)
    expect(stash.find(noteTextFor(a), "ses_b")).toBeUndefined()
    expect(stash.find(`${noteTextFor(a)} — please attach this`, "ses_b")).toBeUndefined()
    // and a note-like description without a token matches nothing anywhere
    expect(stash.find("[media attached: media/music.wav (audio/wav, 2.3 MB)]", "ses_a")).toBeUndefined()
    expect(stash.find("[media attached: media/music.wav (audio/wav, 2.3 MB)]", "ses_b")).toBeUndefined()
  })

  test("injectMediaIntoChatBody only injects for the owning session", () => {
    const stash = new MediaStash()
    const a: StashedMedia = { ...AUDIO, sessionId: "ses_a", token: TOKEN_AUDIO }
    stash.put(a)
    const body = { messages: [{ role: "tool", content: noteTextFor(a) as unknown }] }
    // session B's outgoing request carries A's note: no bytes may leave
    expect(injectMediaIntoChatBody(body, stash, "ses_b", ALL, 8)).toBe(0)
    expect(body.messages[0]!.content).toBe(noteTextFor(a))
    // session A's own request injects normally
    expect(injectMediaIntoChatBody(body, stash, "ses_a", ALL, 8)).toBe(1)
    expect(body.messages[0]!.content).toBe(noteTextFor(a))
    expect(body.messages[1]).toEqual({
      role: "user",
      content: [
        { type: "text", text: noteTextFor(a) },
        { type: "input_audio", input_audio: { data: "YXVkaW8=", format: "wav" } },
      ],
    })
  })

  test("deleteSession purges only the deleted session's bytes", () => {
    const stash = stashWith(
      { ...AUDIO, sessionId: "ses_a", token: TOKEN_AUDIO },
      { ...VIDEO, sessionId: "ses_b", token: TOKEN_B },
    )
    stash.deleteSession("ses_a")
    expect(stash.size()).toBe(1)
    expect(stash.find(noteTextFor(AUDIO), "ses_a")).toBeUndefined()
    expect(stash.find(noteTextFor({ ...VIDEO, token: TOKEN_B }), "ses_b")).toBeDefined()
  })

  test("fork re-homes entries: child and parent both own them; deletion keeps the child's copy", () => {
    const stash = new MediaStash()
    const a: StashedMedia = { ...AUDIO, sessionId: "ses_parent", token: TOKEN_AUDIO }
    stash.put(a)
    stash.copySession("ses_parent", "ses_child")
    const note = noteTextFor(a)
    expect(stash.size()).toBe(2)
    expect(stash.find(note, "ses_parent")?.base64).toBe(a.base64)
    expect(stash.find(note, "ses_child")?.base64).toBe(a.base64)
    stash.deleteSession("ses_parent")
    expect(stash.find(note, "ses_parent")).toBeUndefined()
    expect(stash.find(note, "ses_child")?.base64).toBe(a.base64)
    // copying to an unrelated session is what isolation forbids — the API only
    // ever copies along the explicit parent→fork lineage above
    stash.copySession("ses_child", "ses_stranger")
    expect(stash.find(note, "ses_child")?.base64).toBe(a.base64)
  })
})

describe("media parts", () => {
  test("audio becomes input_audio with a mapped format", () => {
    expect(mediaPartsFor(AUDIO)).toEqual([
      { type: "input_audio", input_audio: { data: "YXVkaW8=", format: "wav" } },
    ])
  })

  test("video becomes video_url with a data URL", () => {
    expect(mediaPartsFor(VIDEO)).toEqual([
      { type: "video_url", video_url: { url: "data:video/mp4;base64,dmlkZW8=" } },
    ])
  })

  test("audio format mapping", () => {
    expect(audioFormatOf("audio/x-wav")).toBe("wav")
    expect(audioFormatOf("audio/mpeg")).toBe("mp3")
    expect(audioFormatOf("audio/mp4")).toBe("m4a")
    expect(audioFormatOf("audio/weird")).toBe("weird")
  })

  test("modality classification", () => {
    expect(modalityOfStashed(AUDIO)).toBe("audio")
    expect(modalityOfStashed(VIDEO)).toBe("video")
    expect(modalityOfStashed({ ...AUDIO, mime: "image/png" })).toBeNull()
  })

  test("chat-shaped packages", () => {
    expect(isChatShapedPackage("@opencode/ai/providers/openai-compatible")).toBe(true)
    expect(isChatShapedPackage("@opencode/ai/providers/openrouter")).toBe(true)
    expect(isChatShapedPackage("@opencode/ai/providers/deepinfra")).toBe(true)
    expect(isChatShapedPackage("@opencode/ai/providers/google")).toBe(false)
    expect(isChatShapedPackage("@opencode/ai/providers/openai")).toBe(false)
    expect(isChatShapedPackage(undefined)).toBe(false)
  })

  test("typed-safe packages are only the Google generate-content/interactions routes", () => {
    expect(isTypedSafePackage("@opencode/ai/providers/google")).toBe(true)
    expect(isTypedSafePackage("@opencode/ai/providers/google/interactions")).toBe(true)
    expect(isTypedSafePackage("@opencode/ai/providers/openai/responses")).toBe(false)
    expect(isTypedSafePackage("@opencode/ai/providers/openai-compatible")).toBe(false)
    expect(isTypedSafePackage("@opencode/ai/providers/anthropic")).toBe(false)
    expect(isTypedSafePackage(undefined)).toBe(false)
  })
})

describe("injectMediaIntoResponsesBody", () => {
  test("video note in a function_call_output is delivered in a following user item", () => {
    const stash = stashWith(VIDEO)
    const body: { input: unknown[] } = {
      input: [
        { type: "function_call_output", call_id: "call_1", output: noteTextFor(VIDEO) },
        { type: "message", role: "user", content: [{ type: "input_text", text: "describe it" }] },
      ],
    }
    expect(injectMediaIntoResponsesBody(body, stash, "ses_a", ALL, 8)).toBe(1)
    expect(body.input).toEqual([
      { type: "function_call_output", call_id: "call_1", output: noteTextFor(VIDEO) },
      {
        role: "user",
        content: [{ type: "input_video", video_url: "data:video/mp4;base64,dmlkZW8=" }],
      },
      { type: "message", role: "user", content: [{ type: "input_text", text: "describe it" }] },
    ])
  })

  test("audio note is delivered as input_audio in a following user item", () => {
    const stash = stashWith(AUDIO)
    const body: { input: unknown[] } = {
      input: [{ type: "function_call_output", call_id: "call_1", output: noteTextFor(AUDIO) }],
    }
    expect(injectMediaIntoResponsesBody(body, stash, "ses_a", ALL, 8)).toBe(1)
    expect(body.input).toEqual([
      { type: "function_call_output", call_id: "call_1", output: noteTextFor(AUDIO) },
      {
        role: "user",
        content: [{ type: "input_audio", input_audio: { data: "YXVkaW8=", format: "wav" } }],
      },
    ])
  })

  test("another session's note matches nothing", () => {
    const stash = stashWith(VIDEO)
    const body: { input: unknown[] } = {
      input: [{ type: "function_call_output", call_id: "call_1", output: noteTextFor(VIDEO) }],
    }
    expect(injectMediaIntoResponsesBody(body, stash, "ses_other", ALL, 8)).toBe(0)
    expect(body.input).toEqual([
      { type: "function_call_output", call_id: "call_1", output: noteTextFor(VIDEO) },
    ])
  })
})

describe("injectMediaIntoChatBody", () => {
  test("audio from a tool result is delivered in a separate user message", () => {
    const stash = stashWith(AUDIO)
    const tool = { role: "tool", tool_call_id: "read_audio", content: noteTextFor(AUDIO) }
    const body: { messages: unknown[] } = { messages: [tool] }
    expect(injectMediaIntoChatBody(body, stash, "ses_a", ALL, 8)).toBe(1)
    expect(body.messages).toEqual([
      { role: "tool", tool_call_id: "read_audio", content: noteTextFor(AUDIO) },
      {
        role: "user",
        content: [
          { type: "text", text: noteTextFor(AUDIO) },
          { type: "input_audio", input_audio: { data: "YXVkaW8=", format: "wav" } },
        ],
      },
    ])
  })

  test("messages-shaped tool_result blocks are deliberately not spliced (gateway has no perceivable shape)", () => {
    const stash = stashWith(VIDEO)
    const block = { type: "tool_result", tool_use_id: "toolu_1", content: noteTextFor(VIDEO) }
    const body: { messages: unknown[] } = { messages: [{ role: "user", content: [block] }] }
    expect(injectMediaIntoChatBody(body, stash, "ses_a", ALL, 8)).toBe(0)
    expect(body.messages).toEqual([{ role: "user", content: [block] }])
  })

  test("audio follows the complete parallel tool-result group even at the injection limit", () => {
    const stash = stashWith(AUDIO)
    const messages = [
      { role: "assistant", content: null, tool_calls: [{ id: "read_audio" }, { id: "read_text" }] },
      { role: "tool", tool_call_id: "read_audio", content: noteTextFor(AUDIO) },
      { role: "tool", tool_call_id: "read_text", content: "other result" },
      { role: "assistant", content: "later answer" },
    ]
    const body: { messages: unknown[] } = { messages: structuredClone(messages) }
    expect(injectMediaIntoChatBody(body, stash, "ses_a", ALL, 1)).toBe(1)
    expect(body.messages).toEqual([
      ...messages.slice(0, 3),
      {
        role: "user",
        content: [
          { type: "text", text: noteTextFor(AUDIO) },
          { type: "input_audio", input_audio: { data: "YXVkaW8=", format: "wav" } },
        ],
      },
      messages[3],
    ])
  })

  test("parallel media reads keep video inline and group audio after the tool results", () => {
    const secondAudio = { ...AUDIO, name: "media/second.wav", token: TOKEN_B, base64: "Yg==" }
    const stash = stashWith(AUDIO, VIDEO, secondAudio)
    const messages = [
      { role: "assistant", content: null, tool_calls: [{ id: "audio_a" }, { id: "video" }, { id: "audio_b" }] },
      { role: "tool", tool_call_id: "audio_a", content: noteTextFor(AUDIO) },
      { role: "tool", tool_call_id: "video", content: noteTextFor(VIDEO) },
      { role: "tool", tool_call_id: "audio_b", content: noteTextFor(secondAudio) },
    ]
    const body: { messages: unknown[] } = { messages: structuredClone(messages) }
    expect(injectMediaIntoChatBody(body, stash, "ses_a", ALL, 8)).toBe(3)
    expect(body.messages).toEqual([
      messages[0],
      messages[1],
      {
        ...messages[2],
        content: [
          { type: "text", text: noteTextFor(VIDEO) },
          { type: "video_url", video_url: { url: "data:video/mp4;base64,dmlkZW8=" } },
        ],
      },
      messages[3],
      {
        role: "user",
        content: [
          { type: "text", text: noteTextFor(AUDIO) },
          { type: "input_audio", input_audio: { data: "YXVkaW8=", format: "wav" } },
          { type: "text", text: noteTextFor(secondAudio) },
          { type: "input_audio", input_audio: { data: "Yg==", format: "wav" } },
        ],
      },
    ])
  })

  test("array-shaped audio tool results retain their text and cache metadata", () => {
    const stash = stashWith(AUDIO)
    const content = [{ type: "text", text: noteTextFor(AUDIO), cache_control: { type: "ephemeral" } }]
    const body: { messages: unknown[] } = {
      messages: [{ role: "tool", tool_call_id: "read_audio", content: structuredClone(content) }],
    }
    expect(injectMediaIntoChatBody(body, stash, "ses_a", ALL, 8)).toBe(1)
    expect(body.messages).toEqual([
      { role: "tool", tool_call_id: "read_audio", content },
      {
        role: "user",
        content: [
          { type: "text", text: noteTextFor(AUDIO) },
          { type: "input_audio", input_audio: { data: "YXVkaW8=", format: "wav" } },
        ],
      },
    ])
  })

  test("audio notes already in user messages still receive inline audio", () => {
    const body = { messages: [{ role: "user", content: noteTextFor(AUDIO) as unknown }] }
    expect(injectMediaIntoChatBody(body, stashWith(AUDIO), "ses_a", ALL, 8)).toBe(1)
    expect(body.messages).toEqual([{
      role: "user",
      content: [
        { type: "text", text: noteTextFor(AUDIO) },
        { type: "input_audio", input_audio: { data: "YXVkaW8=", format: "wav" } },
      ],
    }])
  })

  test("array content gets the part spliced right after the note", () => {
    const stash = stashWith(VIDEO)
    const content: unknown[] = [
      { type: "text", text: "unrelated" },
      { type: "text", text: noteTextFor(VIDEO) },
      { type: "text", text: "after" },
    ]
    const body = { messages: [{ role: "user", content }] }
    expect(injectMediaIntoChatBody(body, stash, "ses_a", ALL, 8)).toBe(1)
    expect(content[1]).toEqual({ type: "text", text: noteTextFor(VIDEO) })
    expect(content[2]).toEqual({ type: "video_url", video_url: { url: "data:video/mp4;base64,dmlkZW8=" } })
    expect(content[3]).toEqual({ type: "text", text: "after" })
  })

  test("unknown notes and non-user/tool roles are untouched", () => {
    const stash = stashWith(AUDIO)
    const body = {
      messages: [
        { role: "assistant", content: noteTextFor(AUDIO) },
        { role: "system", content: noteTextFor(AUDIO) },
        { role: "tool", content: "[media attached: nothing.wav (audio/wav, 1 KB)]" },
      ],
    }
    expect(injectMediaIntoChatBody(body, stash, "ses_a", ALL, 8)).toBe(0)
  })

  test("modalities outside the allowed set are not injected", () => {
    const stash = stashWith(AUDIO, VIDEO)
    const body = { messages: [{ role: "tool", content: noteTextFor(VIDEO) }] }
    expect(injectMediaIntoChatBody(body, stash, "ses_a", new Set(["audio"] as const), 8)).toBe(0)
  })

  test("budget caps the number of injected parts", () => {
    const stash = stashWith(AUDIO, VIDEO)
    const body = {
      messages: [
        { role: "tool", content: noteTextFor(AUDIO) },
        { role: "tool", content: noteTextFor(VIDEO) },
      ],
    }
    expect(injectMediaIntoChatBody(body, stash, "ses_a", ALL, 1)).toBe(1)
    expect(body.messages[0]!.content).toBe(noteTextFor(AUDIO))
    expect(body.messages[1]!.content).toBe(noteTextFor(VIDEO))
    expect(body.messages[2]!.role).toBe("user")
  })

  test("non-chat bodies and empty messages are no-ops", () => {
    const stash = stashWith(AUDIO)
    expect(injectMediaIntoChatBody({}, stash, "ses_a", ALL, 8)).toBe(0)
    expect(injectMediaIntoChatBody({ messages: "nope" }, stash, "ses_a", ALL, 8)).toBe(0)
    expect(injectMediaIntoChatBody({ messages: [] }, stash, "ses_a", ALL, 8)).toBe(0)
  })
})

describe("decodeJsonBody", () => {
  const payload = { messages: [{ role: "tool", content: "ok" }] }
  const plain = Buffer.from(JSON.stringify(payload), "utf8")

  test("decodes uncompressed JSON bodies", () => {
    expect(decodeJsonBody(plain, null)).toEqual(payload)
    expect(decodeJsonBody(plain, "")).toEqual(payload)
    expect(decodeJsonBody(plain, "identity")).toEqual(payload)
  })

  test("decodes gzip, deflate, and brotli compressed JSON bodies", () => {
    expect(decodeJsonBody(gzipSync(plain), "gzip")).toEqual(payload)
    expect(decodeJsonBody(gzipSync(plain), "GZIP")).toEqual(payload)
    expect(decodeJsonBody(deflateSync(plain), "deflate")).toEqual(payload)
    expect(decodeJsonBody(brotliCompressSync(plain), "br")).toEqual(payload)
  })

  test("returns undefined on unknown encodings or corrupt payloads", () => {
    expect(decodeJsonBody(plain, "zstd")).toBeUndefined()
    expect(decodeJsonBody(Buffer.from("not-gzip"), "gzip")).toBeUndefined()
    expect(decodeJsonBody(Buffer.from("{bad"), null)).toBeUndefined()
  })
})

describe("encodeJsonBody", () => {
  const payload = {
    messages: [
      { role: "user", content: "long conversation context ".repeat(200) },
      { role: "tool", content: [{ type: "text", text: "ok" }] },
    ],
  }

  test("preserves uncompressed JSON when no content-encoding was set", () => {
    const encoded = encodeJsonBody(payload, null)
    expect(encoded.contentEncoding).toBeUndefined()
    expect(decodeJsonBody(encoded.bytes, encoded.contentEncoding)).toEqual(payload)
  })

  test("round-trips gzip, deflate, and brotli while compressing the payload", () => {
    const plainBytes = Buffer.byteLength(JSON.stringify(payload), "utf8")
    for (const encoding of ["gzip", "x-gzip", "deflate", "br"] as const) {
      const encoded = encodeJsonBody(payload, encoding)
      expect(encoded.contentEncoding).toBe(encoding)
      expect(encoded.bytes.byteLength).toBeLessThan(plainBytes)
      expect(decodeJsonBody(encoded.bytes, encoded.contentEncoding)).toEqual(payload)
    }
  })
})
