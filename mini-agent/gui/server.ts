import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { readFile, readdir, realpath } from "node:fs/promises"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import { basename, dirname, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import type { Context } from "@deepseek-ai/cordis"
import type { GuiPlugin } from "../gui.js"

const MAX_BODY_BYTES = 1024 * 1024
const SSE_COALESCE_MS = 40

type CachedAsset = {
  contentType: string
  body: Buffer
  cacheControl: string
}

/** 启动本地 GUI HTTP + 事件驱动 SSE 服务（空闲零轮询）。 */
export async function startGuiServer(
  ctx: Context,
  gui: GuiPlugin,
  port: number,
): Promise<string> {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("Invalid GUI port")
  }

  const assets = await loadStaticAssets()
  const clients = new Set<ServerResponse>()
  let origin = ""
  let previousSnapshot = ""
  let flushTimer: ReturnType<typeof setTimeout> | undefined

  const broadcastNow = () => {
    flushTimer = undefined
    if (clients.size === 0) return
    let snapshot: string
    try {
      snapshot = JSON.stringify(gui.getState())
    } catch {
      return
    }
    if (snapshot === previousSnapshot) return
    previousSnapshot = snapshot
    const payload = `data: ${snapshot}\n\n`
    for (const client of clients) {
      if (client.destroyed || client.writableEnded) {
        clients.delete(client)
        continue
      }
      client.write(payload)
    }
  }

  const scheduleBroadcast = () => {
    if (clients.size === 0 || flushTimer !== undefined) return
    flushTimer = setTimeout(broadcastNow, SSE_COALESCE_MS)
  }

  const unsubscribe = gui.subscribe(scheduleBroadcast)

  const server = createServer(async (req, res) => {
    try {
      if (
        `http://${req.headers.host}` !== origin ||
        (req.headers.origin && req.headers.origin !== origin)
      ) {
        res.writeHead(403, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Forbidden origin" }))
        return
      }

      const url = new URL(req.url ?? "/", origin)
      const json = (value: unknown, status = 200) => {
        res.writeHead(status, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        })
        res.end(JSON.stringify(value))
      }

      if (req.method === "GET") {
        const asset = assets.get(url.pathname)
        if (asset) {
          const headers: Record<string, string> = {
            "Content-Type": asset.contentType,
            "Cache-Control": asset.cacheControl,
          }
          if (url.pathname === "/") {
            headers["Content-Security-Policy"] =
              "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'"
          }
          res.writeHead(200, headers)
          res.end(asset.body)
          return
        }

        if (url.pathname === "/api/events") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          })
          clients.add(res)
          const initial = JSON.stringify(gui.getState())
          previousSnapshot = initial
          res.write(`data: ${initial}\n\n`)
          const cleanupClient = () => clients.delete(res)
          res.on("close", cleanupClient)
          res.on("error", cleanupClient)
          return
        }

        if (url.pathname === "/api/workspaces") {
          if (!ctx.workspaceRegistry.list().length) {
            for (const session of await ctx.sessions.list()) {
              try {
                ctx.workspaceRegistry.create(session.cwd)
              } catch {
                /* historical directory may be unavailable */
              }
            }
          }
          json(await Promise.all(ctx.workspaceRegistry.list().map(async (workspace) => {
            try {
              await readdir(workspace.path)
              return { ...workspace, available: true }
            } catch {
              return { ...workspace, available: false }
            }
          })))
          return
        }

        if (url.pathname === "/api/archives") {
          json(await ctx.sessions.list(undefined, { archived: true }))
          return
        }

        if (url.pathname === "/api/state") {
          json(gui.getState())
          return
        }

        if (url.pathname === "/api/subagents") {
          const sessionId = url.searchParams.get("sessionId")
          if (!sessionId) {
            json({ error: "Missing sessionId" }, 400)
            return
          }
          json(await gui.listSubagents(sessionId))
          return
        }

        if (url.pathname === "/api/directories") {
          const input = url.searchParams.get("path") || homedir() + sep
          const expanded = input === "~"
            ? homedir() + sep
            : input.startsWith("~/")
              ? homedir() + input.slice(1)
              : input
          const completing = url.searchParams.get("complete") === "1"
          const absolute = resolve(homedir(), expanded)
          const filter = completing && !expanded.endsWith(sep) && !expanded.endsWith("/")
            ? basename(absolute)
            : ""
          const path = await realpath(filter ? dirname(absolute) : absolute)
          const entries = await readdir(path, { withFileTypes: true })
          json({
            path,
            parent: dirname(path),
            separator: sep,
            directories: entries
              .filter((e) => e.isDirectory() && e.name.toLowerCase().includes(filter.toLowerCase()))
              .map((e) => e.name)
              .sort(),
          })
          return
        }

        if (url.pathname === "/api/sessions") {
          json(await gui.listSessions(url.searchParams.get("cwd") || homedir()))
          return
        }

        res.writeHead(404, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Not found" }))
        return
      }

      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Method not allowed" }))
        return
      }

      if (!req.headers["content-type"]?.startsWith("application/json")) {
        res.writeHead(415, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Unsupported media type" }))
        return
      }

      const data = await readJsonBody(req)
      const str = (key: string) => {
        if (typeof data[key] !== "string") throw new Error(`Missing ${key}`)
        return data[key] as string
      }

      if (url.pathname === "/api/workspaces") {
        json(ctx.workspaceRegistry.create(str("path")))
        return
      }

      switch (url.pathname) {
        case "/api/create":
          gui.createSession(str("cwd"), str("name"))
          break
        case "/api/delete-archived":
          await gui.deleteArchivedSession(str("id"))
          break
        case "/api/archive":
          await gui.archiveSession(str("id"), true)
          break
        case "/api/unarchive":
          await gui.archiveSession(str("id"), false)
          break
        case "/api/view":
          await gui.viewSession(str("id"))
          break
        case "/api/open":
          await gui.openSession(str("id"))
          break
        case "/api/rename":
          await gui.renameSession(str("id"), str("name"))
          break
        case "/api/send":
          gui.sendMessage(str("text"))
          break
        case "/api/cancel":
          gui.cancel()
          break
        case "/api/job-kill":
          gui.killJob(str("id"))
          break
        case "/api/approval":
          gui.respondApproval(str("id"), str("outcome") as "allowed-once")
          break
        default:
          res.writeHead(404, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: "Not found" }))
          return
      }
      json(gui.getState())
    } catch (error) {
      const status = error instanceof HttpStatusError ? error.status : 400
      if (!res.headersSent) {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
      }
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
    }
  })

  const cleanup = () => {
    unsubscribe()
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer)
      flushTimer = undefined
    }
    for (const client of clients) client.end()
    clients.clear()
    server.close()
    server.closeAllConnections()
  }

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen)
      server.listen(port, "127.0.0.1", () => {
        const address = server.address()
        if (!address || typeof address === "string") {
          rejectListen(new Error("No server address"))
          return
        }
        origin = `http://127.0.0.1:${address.port}`
        resolveListen()
      })
    })
  } catch (error) {
    cleanup()
    throw error
  }

  ctx.effect(() => cleanup, "gui http server")
  return origin
}

class HttpStatusError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let totalBytes = 0
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk as Buffer
    totalBytes += buf.byteLength
    if (totalBytes > MAX_BODY_BYTES) {
      throw new HttpStatusError(413, "Request too large")
    }
    chunks.push(buf)
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpStatusError(400, "Request body must be a JSON object")
  }
  return parsed as Record<string, unknown>
}

async function loadStaticAssets(): Promise<Map<string, CachedAsset>> {
  const require = createRequire(import.meta.url)
  const files: Array<[string, URL, string, string]> = [
    ["/", new URL("./index.html", import.meta.url), "text/html; charset=utf-8", "no-cache"],
    ["/app.css", new URL("./app.css", import.meta.url), "text/css; charset=utf-8", "no-cache"],
    ["/app.js", new URL("./app.js", import.meta.url), "text/javascript; charset=utf-8", "no-cache"],
    ["/markdown.js", new URL("./markdown.js", import.meta.url), "text/javascript; charset=utf-8", "no-cache"],
    ["/vendor/marked.js", pathToFileURL(require.resolve("marked")), "text/javascript; charset=utf-8", "public, max-age=3600"],
    ["/vendor/purify.js", new URL("./purify.es.mjs", pathToFileURL(require.resolve("dompurify"))), "text/javascript; charset=utf-8", "public, max-age=3600"],
  ]

  const map = new Map<string, CachedAsset>()
  await Promise.all(files.map(async ([route, url, contentType, cacheControl]) => {
    map.set(route, {
      contentType,
      body: await readFile(url),
      cacheControl,
    })
  }))
  return map
}
