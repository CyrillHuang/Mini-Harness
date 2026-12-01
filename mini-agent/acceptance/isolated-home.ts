import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "mini-agent-acceptance-"))
process.env.MINI_AGENT_HOME = home
// 非沙箱验收测试在各类 CI / 容器 / 无 bwrap 环境下运行，预先关闭隔离沙箱；
// 生产默认值（workspace-write + 断网）由 acceptance/sandbox.ts 在空白状态目录中专项验证。
writeFileSync(join(home, "settings.json"), JSON.stringify({ version: 1, sandboxMode: "off" }), "utf8")
process.once("exit", () => rmSync(home, { recursive: true, force: true }))
