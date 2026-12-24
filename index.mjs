// Magpie Screen History: captures every monitor once a second and keeps the
// last hour as PNG files in ~/mcp-screenshots, exposed as Magpie plugin tools.
//
// The tools are served by Magpie as an HTTP MCP server in the Library
// (/mcp/magpie/tools/magpie-screen-history). A background PowerShell worker
// (capture.ps1) does the actual capture, so recording continues whenever
// Magpie is running, not only while an agent session is open.
//
// Windows only, no npm dependencies: Node/Bun built-ins plus Windows
// PowerShell + .NET (System.Drawing / System.Windows.Forms).

import { spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const WORKER_SCRIPT = join(PLUGIN_DIR, "capture.ps1")
const DEFAULT_DIR = join(homedir(), "mcp-screenshots")
const DEFAULT_INTERVAL = 1
const DEFAULT_RETENTION = 3600
const DEFAULT_TOLERANCE = 5
const WORKER_STATE_FILE = ".worker.json"
const HEARTBEAT_FILE = ".worker-heartbeat"
const HEARTBEAT_STALE_SECONDS = 10
const TS_RE = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})_mon(\d+)\.png$/

const worker = {
  heartbeatTimer: null,
  watchdogTimer: null,
  child: null,
  error: null,
}

function expandHome(p) {
  if (p === "~") return homedir()
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2))
  return p
}

function numberFromEnv(name, fallback, min) {
  const raw = process.env[name]
  if (raw === undefined || raw === "") return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, n)
}

function getConfig() {
  const rawDir = process.env.SCREENSHOT_MCP_DIR || DEFAULT_DIR
  return {
    dir: resolve(expandHome(rawDir)),
    interval: numberFromEnv("SCREENSHOT_MCP_INTERVAL", DEFAULT_INTERVAL, 0.2),
    retention: numberFromEnv("SCREENSHOT_MCP_RETENTION", DEFAULT_RETENTION, 1),
  }
}

function pad(n) {
  return String(n).padStart(2, "0")
}

function formatStamp(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`
}

function formatDisplay(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function parseTimeArg(value) {
  if (typeof value !== "string") throw new Error("时间参数必须是字符串")
  const text = value.trim()
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ _T](\d{2})[-:](\d{2})(?:[-:](\d{2}))?)?$/.exec(text)
  if (m) {
    const y = Number(m[1])
    const mo = Number(m[2])
    const d = Number(m[3])
    const h = m[4] !== undefined ? Number(m[4]) : 0
    const mi = m[5] !== undefined ? Number(m[5]) : 0
    const s = m[6] !== undefined ? Number(m[6]) : 0
    const dt = new Date(y, mo - 1, d, h, mi, s, 0)
    if (
      dt.getFullYear() !== y ||
      dt.getMonth() !== mo - 1 ||
      dt.getDate() !== d ||
      dt.getHours() !== h ||
      dt.getMinutes() !== mi ||
      dt.getSeconds() !== s
    ) {
      throw new Error(`无效时间 ${JSON.stringify(value)}`)
    }
    return dt
  }
  if (/T/.test(text) && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const dt = new Date(text)
    if (!Number.isNaN(dt.getTime())) return new Date(Math.floor(dt.getTime() / 1000) * 1000)
  }
  throw new Error(`无法解析时间 ${JSON.stringify(value)}，示例格式：2026-12-24 15:04:05 或 2026-12-24_15-04-05`)
}

function entryFromName(name) {
  const m = TS_RE.exec(name)
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  const h = Number(m[4])
  const mi = Number(m[5])
  const s = Number(m[6])
  const ts = new Date(y, mo - 1, d, h, mi, s, 0)
  if (
    ts.getFullYear() !== y ||
    ts.getMonth() !== mo - 1 ||
    ts.getDate() !== d ||
    ts.getHours() !== h ||
    ts.getMinutes() !== mi ||
    ts.getSeconds() !== s
  ) {
    return null
  }
  return { name, ts, monitor: Number(m[7]) }
}

function listWindowEntries(cfg) {
  let names
  try {
    names = readdirSync(cfg.dir)
  } catch {
    return []
  }
  const cutoff = Date.now() - cfg.retention * 1000
  const entries = []
  for (const name of names) {
    const entry = entryFromName(name)
    if (!entry) continue
    if (entry.ts.getTime() < cutoff) continue
    const path = join(cfg.dir, name)
    try {
      const st = statSync(path)
      if (!st.isFile()) continue
      entry.path = path
      entry.size = st.size
    } catch {
      continue
    }
    entries.push(entry)
  }
  entries.sort((a, b) => a.ts.getTime() - b.ts.getTime() || a.monitor - b.monitor)
  return entries
}

function entryMeta(entry) {
  return {
    name: entry.name,
    timestamp: formatDisplay(entry.ts),
    file_timestamp: formatStamp(entry.ts),
    monitor: entry.monitor,
    size_bytes: entry.size,
  }
}

function filterMonitor(entries, monitor) {
  if (monitor === undefined || monitor === null) return entries
  return entries.filter((e) => e.monitor === monitor)
}

function latestEntries(entries, monitor) {
  const filtered = filterMonitor(entries, monitor)
  if (!filtered.length) return []
  const newest = filtered[filtered.length - 1].ts.getTime()
  return filtered.filter((e) => e.ts.getTime() === newest)
}

function nearestEntries(entries, at, toleranceSeconds, monitor) {
  const filtered = filterMonitor(entries, monitor)
  if (!filtered.length) return []
  let best = filtered[0]
  let bestDiff = Math.abs(best.ts.getTime() - at.getTime())
  for (const e of filtered) {
    const diff = Math.abs(e.ts.getTime() - at.getTime())
    if (diff < bestDiff) {
      best = e
      bestDiff = diff
    }
  }
  if (bestDiff > toleranceSeconds * 1000) return []
  const target = best.ts.getTime()
  return filtered.filter((e) => e.ts.getTime() === target)
}

function imageResult(entries, emptyMessage) {
  if (!entries.length) return emptyMessage
  const target = entries[0].ts
  const meta = {
    timestamp: formatDisplay(target),
    file_timestamp: formatStamp(target),
    files: [],
  }
  const content = []
  for (const entry of entries) {
    let data
    try {
      data = readFileSync(entry.path).toString("base64")
    } catch {
      continue
    }
    meta.files.push(entryMeta(entry))
    content.push({ type: "image", data, mimeType: "image/png" })
  }
  if (!content.length) return emptyMessage
  return { output: JSON.stringify(meta, null, 2), content }
}

// ---------- capture worker lifecycle ----------

function heartbeatPath(cfg) {
  return join(cfg.dir, HEARTBEAT_FILE)
}

function workerStatePath(cfg) {
  return join(cfg.dir, WORKER_STATE_FILE)
}

function touchHeartbeat(cfg) {
  try {
    mkdirSync(cfg.dir, { recursive: true })
    writeFileSync(heartbeatPath(cfg), String(Date.now()), "utf8")
  } catch {
    // The worker also watches the parent PID; ignoring a transient write error is fine.
  }
}

function spawnWorker(cfg) {
  if (process.platform !== "win32") return
  if (worker.child) return
  if (!existsSync(WORKER_SCRIPT)) {
    worker.error = `找不到截屏 worker 脚本: ${WORKER_SCRIPT}`
    return
  }
  const args = [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    WORKER_SCRIPT,
    "-Directory",
    cfg.dir,
    "-IntervalSeconds",
    String(cfg.interval),
    "-RetentionSeconds",
    String(cfg.retention),
    "-ParentPid",
    String(process.pid),
    "-HeartbeatFile",
    heartbeatPath(cfg),
  ]
  try {
    const child = spawn("powershell.exe", args, { stdio: "ignore", windowsHide: true })
    worker.child = child
    worker.error = null
    child.on("error", (err) => {
      worker.error = `启动截屏 worker 失败: ${err.message}`
      worker.child = null
    })
    child.on("exit", (code, signal) => {
      worker.child = null
      if (code && code !== 0) {
        worker.error = `截屏 worker 已退出（code ${code}${signal ? `, ${signal}` : ""}）`
      }
    })
    child.unref?.()
  } catch (err) {
    worker.error = `启动截屏 worker 失败: ${err.message}`
  }
}

function ensureWorker(cfg) {
  if (process.platform !== "win32") return
  if (worker.heartbeatTimer) return
  try {
    mkdirSync(cfg.dir, { recursive: true })
  } catch (err) {
    worker.error = `无法创建截屏目录 ${cfg.dir}: ${err.message}`
    return
  }
  touchHeartbeat(cfg)
  worker.heartbeatTimer = setInterval(() => touchHeartbeat(cfg), 2000)
  worker.heartbeatTimer.unref?.()

  spawnWorker(cfg)
  // If a plugin reload races with the previous worker still holding the
  // directory mutex, the first attempt can exit without taking over. Keep a
  // small watchdog that starts a new worker whenever no live worker is known.
  worker.watchdogTimer = setInterval(() => {
    if (worker.child) return
    const state = readWorkerState(cfg)
    const pid = state && Number.isInteger(Number(state.pid)) ? Number(state.pid) : 0
    if (pid > 0 && isPidAlive(pid)) return
    spawnWorker(cfg)
  }, 3000)
  worker.watchdogTimer.unref?.()
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === "EPERM"
  }
}

function readWorkerState(cfg) {
  try {
    return JSON.parse(readFileSync(workerStatePath(cfg), "utf8").replace(/^\uFEFF/, ""))
  } catch {
    return null
  }
}

function heartbeatAgeSeconds(cfg) {
  try {
    return Math.max(0, (Date.now() - statSync(heartbeatPath(cfg)).mtimeMs) / 1000)
  } catch {
    return null
  }
}

function buildStatus(cfg) {
  const entries = listWindowEntries(cfg)
  const state = readWorkerState(cfg)
  const hbAge = heartbeatAgeSeconds(cfg)
  const workerPid = state && Number.isInteger(Number(state.pid)) ? Number(state.pid) : null
  const alive = workerPid !== null && isPidAlive(workerPid)
  const running = Boolean(alive && (hbAge === null || hbAge <= HEARTBEAT_STALE_SECONDS))
  return {
    running,
    platform_supported: process.platform === "win32",
    directory: cfg.dir,
    interval_seconds: cfg.interval,
    retention_seconds: cfg.retention,
    monitor_count: Array.isArray(state?.monitors) ? state.monitors.length : 0,
    monitors: Array.isArray(state?.monitors) ? state.monitors : [],
    worker_pid: workerPid,
    worker_started_at: state?.startedAt ?? null,
    heartbeat_age_seconds: hbAge === null ? null : Math.round(hbAge * 10) / 10,
    oldest_screenshot: entries.length ? formatDisplay(entries[0].ts) : null,
    newest_screenshot: entries.length ? formatDisplay(entries[entries.length - 1].ts) : null,
    screenshots_in_window: entries.length,
    worker_last_error: state?.lastError ?? null,
    plugin_error: worker.error,
    server_time: formatDisplay(new Date()),
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function captureNow() {
  const cfg = getConfig()
  ensureWorker(cfg)
  const started = Date.now()
  const deadline = started + Math.max(3000, cfg.interval * 1000 + 4000)
  let entries = []
  while (Date.now() < deadline) {
    await sleep(100)
    const fresh = listWindowEntries(cfg).filter((e) => {
      try {
        return statSync(e.path).mtimeMs >= started - 100
      } catch {
        return false
      }
    })
    if (fresh.length) {
      entries = latestEntries(fresh)
      break
    }
  }
  if (!entries.length) {
    const reason =
      worker.error ||
      stateError(cfg) ||
      "没有等到新的截屏，截屏 worker 可能未运行；请调用 status 查看 worker_last_error"
    throw new Error(reason)
  }
  return imageResult(entries, "立即截屏失败。")
}

function stateError(cfg) {
  const state = readWorkerState(cfg)
  return state?.lastError ? `截屏 worker 报错: ${state.lastError}` : ""
}

// ---------- tool schemas ----------

const STATUS_ARGS = { type: "object", properties: {} }

const LIST_ARGS = {
  type: "object",
  properties: {
    start: {
      type: "string",
      description: "起始本地时间，如 2026-12-24 15:00:00 或 2026-12-24_15-00-00；省略则不限制。",
    },
    end: {
      type: "string",
      description: "结束本地时间，如 2026-12-24 16:00:00 或 2026-12-24_16-00-00；省略则不限制。",
    },
    monitor: {
      type: "integer",
      minimum: 0,
      description: "显示器编号（从 0 开始，主屏通常为 mon0）；省略则列出所有显示器。",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 2000,
      description: "最多返回多少条记录，默认 100，按从新到旧排列。",
    },
  },
}

const LATEST_ARGS = {
  type: "object",
  properties: {
    monitor: {
      type: "integer",
      minimum: 0,
      description: "显示器编号（从 0 开始）；省略则返回同一时刻所有显示器的图片。",
    },
  },
}

const GET_ARGS = {
  type: "object",
  properties: {
    at: {
      type: "string",
      description: "目标本地时间，如 2026-12-24 15:04:05 或 2026-12-24_15-04-05。",
    },
    monitor: {
      type: "integer",
      minimum: 0,
      description: "显示器编号（从 0 开始）；省略则返回匹配时刻所有显示器的图片。",
    },
    tolerance_seconds: {
      type: "number",
      minimum: 0,
      description: "允许的时间误差秒数，默认 5 秒；超出范围则不返回图片。",
    },
  },
  required: ["at"],
}

const CAPTURE_NOW_ARGS = { type: "object", properties: {} }

// ---------- Magpie plugin ----------

export const MagpieScreenHistoryPlugin = async () => {
  const cfg = getConfig()
  ensureWorker(cfg)

  return {
    tool: {
      status: {
        description:
          "查看截屏历史服务状态：后台截屏 worker 是否运行、截屏目录、间隔与保留时长、显示器信息、滑动窗口内文件数与错误信息。",
        args: STATUS_ARGS,
        async execute() {
          return JSON.stringify(buildStatus(getConfig()), null, 2)
        },
      },
      list_screenshots: {
        description:
          "列出滑动窗口（最近 1 小时）内的截屏 PNG 文件清单，按从新到旧排列，可按时间范围与显示器过滤。返回 JSON 元数据，不返回图片内容。",
        args: LIST_ARGS,
        async execute(args) {
          const cfg = getConfig()
          const a = args || {}
          const start = a.start ? parseTimeArg(a.start) : null
          const end = a.end ? parseTimeArg(a.end) : null
          if (start && end && start.getTime() > end.getTime()) throw new Error("start 不能晚于 end")
          const monitor = a.monitor ?? null
          const limit = Math.max(1, Math.min(2000, Number.isInteger(a.limit) ? a.limit : 100))
          let entries = listWindowEntries(cfg)
          if (start) entries = entries.filter((e) => e.ts.getTime() >= start.getTime())
          if (end) entries = entries.filter((e) => e.ts.getTime() <= end.getTime())
          const matched = entries.length
          const selected = entries.slice(-limit).reverse()
          return JSON.stringify(
            {
              directory: cfg.dir,
              retention_seconds: cfg.retention,
              matched_files: matched,
              returned_files: selected.length,
              screenshots: selected.map(entryMeta),
            },
            null,
            2,
          )
        },
      },
      latest_screenshot: {
        description:
          "获取最近一次截屏的 PNG 图片。省略 monitor 时返回该时刻所有显示器的图片，指定显示器编号时只返回对应显示器。",
        args: LATEST_ARGS,
        async execute(args) {
          const cfg = getConfig()
          const a = args || {}
          const entries = latestEntries(listWindowEntries(cfg), a.monitor ?? null)
          return imageResult(entries, "滑动窗口内没有截屏文件。")
        },
      },
      get_screenshot: {
        description:
          "按本地时间获取最接近的一张截屏 PNG 图片（容差默认 5 秒）。at 支持 2026-12-24 15:04:05 或 2026-12-24_15-04-05 等本地时间格式。",
        args: GET_ARGS,
        async execute(args) {
          const cfg = getConfig()
          const a = args || {}
          const at = parseTimeArg(a.at)
          const tolerance = a.tolerance_seconds === undefined ? DEFAULT_TOLERANCE : Number(a.tolerance_seconds)
          if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error("tolerance_seconds 不能为负数")
          const entries = nearestEntries(listWindowEntries(cfg), at, tolerance, a.monitor ?? null)
          return imageResult(entries, `在 ${a.at} 前后 ${tolerance} 秒内没有截屏。`)
        },
      },
      capture_now: {
        description:
          "立即等待下一次截屏（通常 1 秒内）并返回所有显示器的最新 PNG 图片，同时该截屏也进入 1 小时滑动窗口。",
        args: CAPTURE_NOW_ARGS,
        async execute() {
          return captureNow()
        },
      },
    },
  }
}

// A default export too, for loaders that look for one.
export default MagpieScreenHistoryPlugin
