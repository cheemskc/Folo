import { nanoid } from "nanoid"

import { ipcServices } from "~/lib/client"

interface AIStreamEvent {
  requestId: string
  type: "chunk" | "end" | "error"
  chunk?: Uint8Array
  message?: string
}

const AI_STREAM_IPC_CHANNEL = "ai:stream-event"
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])

/**
 * Executes an HTTP request to an AI provider. In Electron, routes through the main process
 * (`net.fetch`) to honor configured network proxies and avoid browser CORS restrictions.
 */
export async function aiFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const ipcRenderer = typeof window !== "undefined" ? window.electron?.ipcRenderer : undefined
  const aiService = ipcServices?.ai

  if (!ipcRenderer || !aiService) {
    return fetch(url, init)
  }

  const headersObj: Record<string, string> = {}
  if (init.headers) {
    const normalized = new Headers(init.headers)
    normalized.forEach((value, key) => {
      headersObj[key] = value
    })
  }

  const body = typeof init.body === "string" ? init.body : undefined
  const method = init.method ?? "POST"
  const requestId = nanoid()

  if (init.signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError")
  }

  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
  let streamClosed = false
  const bufferedEvents: AIStreamEvent[] = []
  let unsubscribeIpc: (() => void) | null = null

  const cleanup = () => {
    if (unsubscribeIpc) {
      unsubscribeIpc()
      unsubscribeIpc = null
    } else {
      ipcRenderer.removeListener(AI_STREAM_IPC_CHANNEL, handleEvent)
    }
    init.signal?.removeEventListener("abort", handleAbort)
  }

  const applyEvent = (payload: AIStreamEvent) => {
    if (streamClosed || !streamController) return
    if (payload.type === "chunk" && payload.chunk) {
      streamController.enqueue(
        payload.chunk instanceof Uint8Array ? payload.chunk : new Uint8Array(payload.chunk),
      )
    } else if (payload.type === "end") {
      streamClosed = true
      cleanup()
      streamController.close()
    } else if (payload.type === "error") {
      streamClosed = true
      cleanup()
      streamController.error(new Error(payload.message || "AI stream interrupted"))
    }
  }

  function handleEvent(_event: unknown, payload: AIStreamEvent) {
    if (!payload || payload.requestId !== requestId) return
    if (!streamController) {
      bufferedEvents.push(payload)
      return
    }
    applyEvent(payload)
  }

  function handleAbort() {
    if (streamClosed) return
    streamClosed = true
    cleanup()
    void aiService?.abortStream({ requestId })
    streamController?.error(new DOMException("The operation was aborted.", "AbortError"))
  }

  const maybeUnsub = ipcRenderer.on(AI_STREAM_IPC_CHANNEL, handleEvent) as unknown
  if (typeof maybeUnsub === "function") {
    unsubscribeIpc = maybeUnsub as () => void
  }
  init.signal?.addEventListener("abort", handleAbort, { once: true })

  try {
    const meta = await aiService.startStream({
      requestId,
      url,
      method,
      headers: headersObj,
      body,
    })

    if (NULL_BODY_STATUSES.has(meta.status)) {
      streamClosed = true
      cleanup()
      return new Response(null, {
        status: meta.status,
        statusText: meta.statusText,
        headers: meta.headers,
      })
    }

    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
        while (bufferedEvents.length > 0) {
          const ev = bufferedEvents.shift()
          if (ev) applyEvent(ev)
        }
      },
      cancel() {
        if (!streamClosed) {
          streamClosed = true
          cleanup()
          void aiService?.abortStream({ requestId })
        }
      },
    })

    return new Response(readable, {
      status: meta.status,
      statusText: meta.statusText,
      headers: meta.headers,
    })
  } catch (error) {
    streamClosed = true
    cleanup()
    throw error
  }
}
