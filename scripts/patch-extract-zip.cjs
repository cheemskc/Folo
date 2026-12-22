"use strict"

const { execFile } = require("node:child_process")
const fs = require("node:fs/promises")
const Module = require("node:module")
const path = require("node:path")
const { promisify } = require("node:util")

const execFileAsync = promisify(execFile)

// Work around extract-zip@2.0.1 / yauzl@2.10.0 stream.pipeline stall on Node 26+
// by delegating zip extraction to the platform's native archive extractor.
const originalLoad = Module._load
Module._load = function patchedLoad(request, parent, isMain) {
  if (
    request === "extract-zip" &&
    (process.platform === "darwin" || process.platform === "linux")
  ) {
    return async function nativeExtractZip(zipPath, opts = {}) {
      if (!opts.dir || !path.isAbsolute(opts.dir)) {
        throw new Error("Target directory is expected to be absolute")
      }
      await fs.mkdir(opts.dir, { recursive: true })
      if (process.platform === "darwin") {
        await execFileAsync("ditto", ["-x", "-k", zipPath, opts.dir], {
          maxBuffer: 10 * 1024 * 1024,
        })
      } else {
        await execFileAsync("unzip", ["-qq", "-o", zipPath, "-d", opts.dir], {
          maxBuffer: 10 * 1024 * 1024,
        })
      }
    }
  }
  return originalLoad.call(this, request, parent, isMain)
}
