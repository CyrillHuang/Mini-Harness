import { spawn } from "node:child_process"
import { readdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const acceptanceDir = dirname(fileURLToPath(import.meta.url))
const SKIP_FILES = new Set(["isolated-home.ts", "run-all.ts"])

const files = (await readdir(acceptanceDir))
  .filter((name) => name.endsWith(".ts") && !SKIP_FILES.has(name))
  .sort()

let passed = 0
const failed: Array<{ file: string; output: string }> = []

for (const file of files) {
  const fullPath = join(acceptanceDir, file)
  const start = Date.now()
  const result = await runScript(fullPath)
  const elapsed = Date.now() - start
  if (result.code === 0) {
    passed += 1
    console.log(`PASS  ${file} (${elapsed}ms)`)
  } else {
    failed.push({ file, output: result.output })
    console.error(`FAIL  ${file} (${elapsed}ms)`)
    if (result.output.trim()) {
      console.error(result.output.trim().split("\n").map((line) => `      ${line}`).join("\n"))
    }
  }
}

console.log(`\nSummary: ${passed}/${files.length} passed, ${failed.length} failed`)
if (failed.length > 0) {
  process.exitCode = 1
}

function runScript(scriptPath: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", scriptPath],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env,
      },
    )
    let output = ""
    child.stdout?.on("data", (chunk: Buffer | string) => { output += String(chunk) })
    child.stderr?.on("data", (chunk: Buffer | string) => { output += String(chunk) })
    child.on("error", (error) => {
      resolve({ code: 1, output: `${output}\n${error.message}` })
    })
    child.on("close", (code) => {
      resolve({ code: code ?? 1, output })
    })
  })
}
