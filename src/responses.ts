import type { MediaStash } from "./injection.ts"

export const RESPONSES_PACKAGE = "@opencode/ai/providers/openai/responses"

// Keep tool results contiguous and only resolve notes from the owning session.
export function injectResponses(body: { input?: unknown }, stash: MediaStash, session: string, limit: number) {
  if (!Array.isArray(body.input)) return 0
  const input: unknown[] = []
  let parts: unknown[] = []
  let count = 0
  for (const [i, item] of body.input.entries()) {
    input.push(item)
    if (item?.type !== "function_call_output") continue
    const text = Array.isArray(item.output) ? item.output.map((p: { text?: string }) => p?.text).join("\n") : item.output
    const media = typeof text === "string" && stash.find(text, session)
    if (media && count < limit && media.mime.startsWith("audio/")) {
      const mime = media.mime === "audio/wave" ? "audio/wav" : media.mime
      parts.push({ type: "input_audio", audio_url: `data:${mime};base64,${media.base64}` })
      count++
    }
    if (parts.length && body.input[i + 1]?.type !== "function_call_output") {
      input.push({ role: "user", content: parts })
      parts = []
    }
  }
  if (count) body.input = input
  return count
}
