import type { ChildProcess } from "node:child_process"
import { spawn } from "node:child_process"
import os from "node:os"

import { BrowserWindow, net } from "electron"
import { getIpcContext, IpcMethod, IpcService } from "electron-ipc-decorator"

import type { LocalAICliKind, LocalCliDetectionItem, LocalCliModelInfo } from "./ai-cli"
import {
  buildAugmentedCliEnv,
  buildCliSpawnSpec,
  CLI_DEFAULT_COMMANDS,
  createCliOutputParser,
  detectAllLocalClis,
  listLocalCliModels,
  resolveCliExecutable,
  sanitizeCliStderr,
} from "./ai-cli"

export type { LocalAICliKind, LocalCliDetectionItem, LocalCliModelInfo } from "./ai-cli"

export interface AIHttpRequestInput {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
}

export interface AIHttpResponseOutput {
  status: number
  statusText: string
  headers: [string, string][]
  body: string
}

export interface AIStreamRequestInput extends AIHttpRequestInput {
  requestId: string
}

export interface AIStreamStartOutput {
  status: number
  statusText: string
  headers: [string, string][]
}

export type AIStreamEventPayload =
  | {
      requestId: string
      type: "chunk"
      chunk: Uint8Array
    }
  | {
      requestId: string
      type: "end"
    }
  | {
      requestId: string
      type: "error"
      message: string
    }

export interface AICliStreamRequestInput {
  requestId: string
  cli: LocalAICliKind
  commandPath?: string | null
  model?: string | null
  system?: string
  prompt: string
}

export type AICliStreamEventPayload =
  | {
      requestId: string
      type: "delta"
      deltaType: "text" | "reasoning"
      delta: string
    }
  | {
      requestId: string
      type: "end"
    }
  | {
      requestId: string
      type: "error"
      message: string
    }

export const AI_STREAM_IPC_CHANNEL = "ai:stream-event"
export const AI_CLI_STREAM_IPC_CHANNEL = "ai:cli-stream-event"

const MAX_STDERR_BYTES = 16_384

const terminateChildProcess = (child: ChildProcess) => {
  if (child.killed || child.exitCode !== null) return
  try {
    child.kill("SIGTERM")
  } catch {
    return
  }
  const killTimer = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill("SIGKILL")
      } catch {
        // Ignore already-exited process
      }
    }
  }, 2000)
  killTimer.unref()
}

export class AIService extends IpcService {
  static override readonly groupName = "ai"

  private activeStreams = new Map<string, AbortController>()
  private activeCliProcesses = new Map<string, { child: ChildProcess; aborted: boolean }>()

  @IpcMethod()
  async detectLocalClis(): Promise<Record<LocalAICliKind, LocalCliDetectionItem>> {
    return detectAllLocalClis()
  }

  @IpcMethod()
  async listLocalCliModels(input: {
    cli: LocalAICliKind
    commandPath?: string | null
  }): Promise<LocalCliModelInfo[]> {
    return listLocalCliModels(input.cli, input.commandPath)
  }

  @IpcMethod()
  async request(input: AIHttpRequestInput): Promise<AIHttpResponseOutput> {
    const response = await net.fetch(input.url, {
      method: input.method ?? "POST",
      headers: input.headers,
      body: input.body,
    })

    return {
      status: response.status,
      statusText: response.statusText,
      headers: Array.from(response.headers.entries()),
      body: await response.text(),
    }
  }

  @IpcMethod()
  async startStream(input: AIStreamRequestInput): Promise<AIStreamStartOutput> {
    const { sender } = getIpcContext()
    const window = BrowserWindow.fromWebContents(sender)
    const controller = new AbortController()
    this.activeStreams.set(input.requestId, controller)

    try {
      const response = await net.fetch(input.url, {
        method: input.method ?? "POST",
        headers: input.headers,
        body: input.body,
        signal: controller.signal,
      })

      const headers = Array.from(response.headers.entries())
      const sendEvent = (payload: AIStreamEventPayload) => {
        if (window && !window.isDestroyed() && !sender.isDestroyed()) {
          sender.send(AI_STREAM_IPC_CHANNEL, payload)
        }
      }

      void (async () => {
        try {
          if (!response.body) {
            sendEvent({ requestId: input.requestId, type: "end" })
            return
          }
          const reader = response.body.getReader()
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (value) {
              sendEvent({
                requestId: input.requestId,
                type: "chunk",
                chunk: value,
              })
            }
          }
          sendEvent({ requestId: input.requestId, type: "end" })
        } catch (error) {
          if (!controller.signal.aborted) {
            sendEvent({
              requestId: input.requestId,
              type: "error",
              message: error instanceof Error ? error.message : String(error),
            })
          }
        } finally {
          this.activeStreams.delete(input.requestId)
        }
      })()

      return {
        status: response.status,
        statusText: response.statusText,
        headers,
      }
    } catch (error) {
      this.activeStreams.delete(input.requestId)
      throw error
    }
  }

  @IpcMethod()
  async abortStream(input: { requestId: string }): Promise<void> {
    const controller = this.activeStreams.get(input.requestId)
    if (controller) {
      controller.abort()
      this.activeStreams.delete(input.requestId)
    }
  }

  @IpcMethod()
  async startCliStream(input: AICliStreamRequestInput): Promise<{ executablePath: string }> {
    const { sender } = getIpcContext()
    const window = BrowserWindow.fromWebContents(sender)

    const executablePath = resolveCliExecutable(input.cli, input.commandPath)
    if (!executablePath) {
      const target = input.commandPath?.trim() || CLI_DEFAULT_COMMANDS[input.cli]
      throw new Error(
        `Local CLI executable "${target}" was not found. Make sure it is installed or configure its full path.`,
      )
    }

    const spec = buildCliSpawnSpec({
      cli: input.cli,
      prompt: input.prompt,
      system: input.system,
      model: input.model,
    })

    const child = spawn(executablePath, spec.args, {
      cwd: os.tmpdir(),
      env: buildAugmentedCliEnv(input.cli),
      stdio: ["pipe", "pipe", "pipe"],
    })

    const state = { child, aborted: false }
    this.activeCliProcesses.set(input.requestId, state)

    const sendEvent = (payload: AICliStreamEventPayload) => {
      if (window && !window.isDestroyed() && !sender.isDestroyed()) {
        sender.send(AI_CLI_STREAM_IPC_CHANNEL, payload)
      }
    }

    let settled = false
    const finishWithError = (message: string) => {
      if (settled) return
      settled = true
      this.activeCliProcesses.delete(input.requestId)
      if (!state.aborted) {
        sendEvent({ requestId: input.requestId, type: "error", message })
      }
    }

    const finishSuccess = () => {
      if (settled) return
      settled = true
      this.activeCliProcesses.delete(input.requestId)
      if (!state.aborted) {
        sendEvent({ requestId: input.requestId, type: "end" })
      }
    }

    const parser = createCliOutputParser(input.cli)
    let stdoutBuffer = ""
    let stderrText = ""

    const processLine = (line: string) => {
      const events = parser.parseLine(line)
      for (const ev of events) {
        if (settled || state.aborted) return
        if (ev.type === "error") {
          finishWithError(ev.message)
          terminateChildProcess(child)
          return
        }
        sendEvent({
          requestId: input.requestId,
          type: "delta",
          deltaType: ev.deltaType,
          delta: ev.delta,
        })
      }
    }

    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      if (settled || state.aborted) return
      stdoutBuffer += chunk
      const lines = stdoutBuffer.split(/\r?\n/)
      stdoutBuffer = lines.pop() ?? ""
      for (const line of lines) {
        processLine(line)
      }
    })

    child.stderr?.setEncoding("utf8")
    child.stderr?.on("data", (chunk: string) => {
      if (stderrText.length < MAX_STDERR_BYTES) {
        stderrText += chunk.slice(0, MAX_STDERR_BYTES - stderrText.length)
      }
    })

    child.on("error", (error) => {
      finishWithError(error instanceof Error ? error.message : String(error))
    })

    child.on("close", (code, signal) => {
      if (!settled && !state.aborted && stdoutBuffer.trim()) {
        processLine(stdoutBuffer)
        stdoutBuffer = ""
      }

      if (settled) return
      if (state.aborted) {
        this.activeCliProcesses.delete(input.requestId)
        return
      }

      if (code && code !== 0) {
        const stderrSummary = sanitizeCliStderr(stderrText)
        finishWithError(
          stderrSummary ||
            `${CLI_DEFAULT_COMMANDS[input.cli]} exited with code ${code}${signal ? ` (${signal})` : ""}`,
        )
        return
      }

      if (!parser.hasEmittedText() && !parser.hasReportedError()) {
        const stderrSummary = sanitizeCliStderr(stderrText)
        if (stderrSummary) {
          finishWithError(stderrSummary)
          return
        }
      }

      finishSuccess()
    })

    if (child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE when child closes stdin early
      })
      if (spec.stdinPrompt !== undefined) {
        child.stdin.end(spec.stdinPrompt, "utf8")
      } else {
        child.stdin.end()
      }
    }

    return { executablePath }
  }

  @IpcMethod()
  async abortCliStream(input: { requestId: string }): Promise<void> {
    const entry = this.activeCliProcesses.get(input.requestId)
    if (!entry) return
    entry.aborted = true
    this.activeCliProcesses.delete(input.requestId)
    terminateChildProcess(entry.child)
  }
}
