import { BrowserWindow, net } from "electron"
import { getIpcContext, IpcMethod, IpcService } from "electron-ipc-decorator"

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

export const AI_STREAM_IPC_CHANNEL = "ai:stream-event"

export class AIService extends IpcService {
  static override readonly groupName = "ai"

  private activeStreams = new Map<string, AbortController>()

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
}
