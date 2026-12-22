import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"

const require = createRequire(import.meta.url)

function ensureElectronBinary() {
  let electronPkgPath
  try {
    electronPkgPath = require.resolve("electron/package.json")
  } catch {
    return
  }

  const electronDir = path.dirname(electronPkgPath)
  const pathTxt = path.join(electronDir, "path.txt")
  const installScript = path.join(electronDir, "install.js")

  if (existsSync(pathTxt) || !existsSync(installScript)) {
    return
  }

  console.info("[ensure-electron] Electron binary missing; running electron/install.js...")

  const mirrors = [
    process.env.ELECTRON_MIRROR,
    "https://npmmirror.com/mirrors/electron/",
    undefined,
  ]

  for (const mirror of mirrors) {
    const env = { ...process.env }
    if (mirror) {
      env.ELECTRON_MIRROR = mirror
    }
    const result = spawnSync(process.execPath, [installScript], {
      cwd: electronDir,
      stdio: "inherit",
      env,
    })
    if (result.status === 0 && existsSync(pathTxt)) {
      console.info("[ensure-electron] Electron binary installed successfully.")
      return
    }
  }

  console.error("[ensure-electron] Failed to download Electron binary.")
  process.exit(1)
}

ensureElectronBinary()
