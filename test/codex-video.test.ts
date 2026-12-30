import { expect, test } from "bun:test"
import { DEFAULT_CODEX_TIMEOUT_SECONDS, VideoRun } from "../src/codex-video.ts"
import { resolveOptions } from "../src/options.ts"
import { quotaState } from "../src/codex-status.ts"
import { configIssues } from "../src/doctor.ts"

test("quota preflight blocks exhausted windows, missing usage and spending caps", () => {
  const primary = { usedPercent: 12 }
  expect(quotaState({ primary }).available).toBeTrue()
  expect(quotaState({ primary, secondary: { usedPercent: 100, resetsAt: 60 } }, 0).message).toContain("1970-01-01T00:01")
  expect(quotaState({ primary, spendControlReached: true }).available).toBeFalse()
  expect(quotaState().available).toBeFalse()
  const trace = new VideoRun()
  trace.accept(JSON.stringify({ type: "turn.failed", error: { message: "usage limit reached" } }))
  expect(() => trace.finish(1)).toThrow("quota exhausted")
})

const message = (text: string) => ({ type: "agent_message", text })
const metadata = { type: "mcp_tool_call", server: "codex_apps", tool: "video_understanding.get_metadata", status: "completed" }
const view = { ...metadata, tool: "video_understanding.video_view", arguments: { modalities: ["frames", "audio"] } }

function run(...items: unknown[]) {
  const trace = new VideoRun()
  for (const item of items) trace.accept(JSON.stringify({ type: "item.completed", item }))
  trace.accept(JSON.stringify({ type: "turn.completed" }))
  return trace.finish()
}

test("Codex video is opt-in and accepts only known efforts", () => {
  expect(resolveOptions({}).codexVideo).toBeUndefined()
  expect(resolveOptions({ codexVideo: "high" }).codexVideo).toBe("high")
  expect(resolveOptions({ codexVideo: "anything" }).codexVideo).toBeUndefined()
})

test("Codex timeout defaults to 15 minutes and accepts positive overrides", () => {
  expect(resolveOptions({}).codexTimeoutSeconds).toBe(DEFAULT_CODEX_TIMEOUT_SECONDS)
  expect(resolveOptions({ codexTimeoutSeconds: 120 }).codexTimeoutSeconds).toBe(120)
  expect(resolveOptions({ codexTimeoutSeconds: 0 }).codexTimeoutSeconds).toBe(DEFAULT_CODEX_TIMEOUT_SECONDS)
  expect(configIssues({ codexTimeoutSeconds: 120 })).toEqual([])
  expect(configIssues({ codexTimeoutSeconds: -1 })).toHaveLength(1)
})

test("timeouts, aborts, spawn errors and CLI failures report their real cause", () => {
  const trace = new VideoRun()
  expect(() => trace.finish(-1, { timedOut: true, timeoutSeconds: 900, effort: "high", stderr: "last stderr line" }))
    .toThrow(/timed out after 900s at high effort.*codexTimeoutSeconds.*last stderr line/s)
  expect(() => new VideoRun().finish(-1, { aborted: true })).toThrow("cancelled")
  expect(() => new VideoRun().finish(-1, { spawnError: "ENOENT" }))
    .toThrow(/Cannot start Codex.*ENOENT/)
  const failed = new VideoRun()
  failed.accept(JSON.stringify({ type: "turn.failed", error: { message: "model unavailable" } }))
  expect(() => failed.finish(1, { stderr: "\x1b[31mboom\x1b[0m\r\n" }))
    .toThrow(/exit code 1.*model unavailable.*boom/s)
})

test("only return the final analysis, never progress or raw connector data", () => {
  expect(run(message("starting"), metadata, view, message("reviewing"), message("00:03 — a bell"))).toBe("00:03 — a bell")
})

test("verbose output includes the timeline but excludes private references and raw results", () => {
  const trace = new VideoRun(true)
  for (const item of [metadata, { ...view, arguments: { start: 5, source_ref: "private" }, result: { data: "private" } }, message("bell")]) {
    trace.accept(JSON.stringify({ type: "item.completed", item }))
  }
  trace.accept(JSON.stringify({ type: "turn.completed" }))
  expect(trace.finish()).toMatch(/get_metadata.*video_view.*"start":5.*Response:\nbell/s)
  expect(trace.finish()).not.toContain("private")
})

test("a plausible answer without a successful video inspection is rejected", () => {
  for (const item of [metadata, { ...view, status: "failed" }, { ...view, server: "other" },
    { ...view, arguments: { modalities: [] } }]) {
    expect(() => run(metadata, item, message("a bell"))).toThrow("No verified")
  }
  expect(() => run(metadata, view, { type: "command_execution" }, message("a bell"))).toThrow("No verified")
})
