import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pkg from "../package.json"
import { inspectCodex } from "./codex-status.ts"
import { videoEffort } from "./codex-video.ts"
import { ffmpegPath } from "./remux.ts"

export function configIssues(raw: unknown) {
  const issues: string[] = []
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (key === "codexVideo" && videoEffort(value)) continue
    if (key === "maxBytes" && typeof value === "number" && Number.isSafeInteger(value) && value > 0) continue
    if (key === "codexTimeoutSeconds" && typeof value === "number" && Number.isFinite(value) && value > 0) continue
    if (["video", "audio", "inject", "matchAllClaims"].includes(key) && typeof value === "boolean") continue
    issues.push(`Check invalid or unsupported option: ${key}`)
  }
  return issues
}

export async function doctor(app: string, raw: unknown, details: string[], signal: AbortSignal) {
  const issues = configIssues(raw)
  const lines = [`oc-media ${pkg.version} loaded; OpenCode ${app}`, ...details]
  try {
    const dir = await mkdtemp(join(tmpdir(), "oc-media-check-"))
    try { await writeFile(join(dir, "test"), "ok") }
    finally { await rm(dir, { recursive: true, force: true }) }
    lines.push("Temporary storage: write and cleanup OK")
  } catch { issues.push("Check temporary directory permissions and available space.") }
  if (await ffmpegPath()) lines.push("FFmpeg available")
  else issues.push("Install FFmpeg for video clips and remuxing.")
  try {
    const status = await inspectCodex(true, signal)
    lines.push(`Codex ${status.version}; ChatGPT login: ${status.login.startsWith("chatgpt")}; Astra listed: ${status.astra}; get_metadata + video_view listed: ${status.connector}`)
    if (!status.login.startsWith("chatgpt")) issues.push("Run codex login with ChatGPT.")
    if (!status.astra) issues.push("Check Astra access and update Codex (tested with 0.177.4).")
    if (!status.connector) issues.push("Check Codex Apps Video Understanding access.")
    if (status.quota.available) lines.push(status.quota.message)
    else issues.push(status.quota.message)
  } catch { issues.push("Cannot query Codex. Check codex --version and OC_MEDIA_CODEX_PATH.") }
  return [...lines, issues.length ? `Attention required:\n- ${issues.join("\n- ")}` : "Inventory checks passed.",
    "Inference requests: 0. Catalog and connector listings do not verify inference."].join("\n")
}
