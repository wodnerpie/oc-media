import { spawn } from "node:child_process"
import { tmpdir } from "node:os"
import { createInterface } from "node:readline"

export const codexPath = () => process.env.OC_MEDIA_CODEX_PATH || "codex"

interface Window { usedPercent: number; resetsAt?: number }
interface Limits {
  primary?: Window
  secondary?: Window
  spendControlReached?: boolean
  rateLimitReachedType?: string
}

export function quotaState(limits?: Limits, now = Date.now()) {
  const windows = [limits?.primary, limits?.secondary].filter((w): w is Window =>
    !!w && Number.isFinite(w.usedPercent) && (!w.resetsAt || w.resetsAt * 1000 > now))
  const full = windows.filter(w => w.usedPercent >= 100)
  const reset = Math.max(...full.map(w => w.resetsAt ?? 0))
  if (limits?.spendControlReached || limits?.rateLimitReachedType || full.length) {
    return { available: false, message: `Codex quota exhausted${reset > 0 ? `; resets ${new Date(reset * 1000).toISOString()}` : ""}.` }
  }
  if (!windows.length) return { available: false, message: "Codex quota unavailable. Check Codex login and connectivity." }
  return { available: true, message: `Codex usage: ${windows.map(w => `${w.usedPercent}%`).join(" / ")} used.` }
}

// Only account and inventory RPCs. No thread/start, turn/start or inference.
export async function inspectCodex(full: boolean, signal?: AbortSignal) {
  const child = spawn(codexPath(), ["app-server"], {
    cwd: tmpdir(), stdio: ["pipe", "pipe", "ignore"], windowsHide: true, signal, timeout: 25_000,
  })
  const failure = new Error("Cannot query Codex. Check codex --version, OC_MEDIA_CODEX_PATH and codex login status.")
  let version = "", login = "", astra = false, connector = false
  let limits: Limits | undefined
  const pending = new Set<number>()
  const send = (method: string, params: object, id?: number) => {
    if (id) pending.add(id)
    child.stdin.write(JSON.stringify({ method, params, id }) + "\n")
  }
  child.on("error", () => child.stdout.destroy(failure))
  child.stdin.on("error", () => child.stdout.destroy(failure))
  const lines = createInterface({ input: child.stdout })
  try {
    send("initialize", { clientInfo: { name: "oc_media", version: "1" }, capabilities: { experimentalApi: true } }, 1)
    for await (const line of lines) {
      const { id, result } = JSON.parse(line)
      if (!pending.delete(id)) continue
      if (id === 1) {
        if (!result) throw failure
        version = result.userAgent?.split(" ")[0]?.split("/")[1] ?? "unknown"
        send("initialized", {})
        send("account/read", {}, 2)
        send("account/rateLimits/read", {}, 3)
        if (full) {
          send("model/list", {}, 4)
          send("mcpServerStatus/list", { serverName: "codex_apps", detail: "toolsAndAuthOnly" }, 5)
        }
      } else if (id === 2) login = result?.account?.type ?? ""
      else if (id === 3) limits = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits
      else if (id === 4) {
        astra = result?.data?.some((m: { id: string }) => m.id === "gpt-6.3-astra") ?? false
        if (!astra && result?.nextCursor) send("model/list", { cursor: result.nextCursor }, 4)
      } else if (id === 5) {
        const tools = result?.data?.find((s: { name: string }) => s.name === "codex_apps")?.tools
        connector = !!(tools?.["video_understanding.get_metadata"] && tools?.["video_understanding.video_view"])
      }
      if (!pending.size) return { version, login, astra, connector, quota: quotaState(limits) }
    }
    throw failure
  } finally {
    lines.close()
    child.stdin.end()
    if (child.exitCode === null) child.kill()
  }
}

export async function requireQuota(signal: AbortSignal) {
  const { login, quota } = await inspectCodex(false, signal)
  if (!login.startsWith("chatgpt")) throw new Error("Codex requires ChatGPT sign-in. Run codex login.")
  if (!quota.available) throw new Error(quota.message)
}
