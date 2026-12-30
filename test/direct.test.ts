import { expect, test } from "bun:test"
import { checkSource, publicAddress } from "../src/direct.ts"
import { injectResponses } from "../src/responses.ts"
import { MediaStash, noteTextFor } from "../src/injection.ts"

test("reject partial, reversed or audio ranges and incompatible media", () => {
  const caps = { audio: true, video: true }
  for (const range of [{ start: 0 }, { end: 1 }, { start: 2, end: 1 }, { start: -1, end: 1 }]) {
    expect(() => checkSource({ path: "v", ...range }, caps, "video/mp4")).toThrow()
  }
  expect(() => checkSource({ path: "a", start: 0, end: 1 }, caps, "audio/mpeg")).toThrow()
  expect(() => checkSource({ path: "a" }, { ...caps, audio: false }, "audio/mpeg")).toThrow()
})

test("URL address checks reject local and mapped private destinations", () => {
  for (const ip of ["127.0.0.1", "::1", "10.1.1.1", "::ffff:192.168.1.2", "169.254.169.254", "fd00::1"]) {
    expect(publicAddress(ip)).toBeFalse()
  }
  expect(publicAddress("1.1.1.1")).toBeTrue()
})

test("Responses audio follows the entire result group and is scoped to the reading session", () => {
  const stash = new MediaStash()
  const audio = { sessionId: "a", token: "1", name: "test.mp3", mime: "audio/mpeg", base64: "YWJj", sizeBytes: 3 }
  stash.put(audio)
  const note = noteTextFor(audio)
  const body: { input: unknown[] } = { input: [{ role: "user", content: note }, ...[note, "other"].map(output => ({ type: "function_call_output", output }))] }
  expect(injectResponses(body, stash, "b", 8)).toBe(0)
  expect(injectResponses(body, stash, "a", 8)).toBe(1)
  expect(body.input[3]).toEqual({ role: "user", content: [{ type: "input_audio", audio_url: "data:audio/mpeg;base64,YWJj" }] })
})
