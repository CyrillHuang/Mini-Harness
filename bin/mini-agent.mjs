#!/usr/bin/env node
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const binDir = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(binDir, "..")
const entryFile = resolve(packageRoot, "mini-agent", "index.ts")
const require = createRequire(import.meta.url)
const tsxLoader = pathToFileURL(require.resolve("tsx")).href

const child = spawn(
  process.execPath,
  ["--import", tsxLoader, entryFile, ...process.argv.slice(2)],
  {
    stdio: "inherit",
    env: process.env,
    cwd: process.cwd(),
  },
)

child.on("error", (error) => {
  console.error(`Failed to launch mini-agent: ${error.message}`)
  process.exit(1)
})

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 1)
})
