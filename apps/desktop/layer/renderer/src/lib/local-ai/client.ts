import type { UserByokProviderConfig } from "@follow/shared/settings/interface"
import { nanoid } from "nanoid"

import { ipcServices } from "~/lib/client"

import { aiFetch } from "./fetch"
import type { LocalAICliProtocol, ResolvedLocalModel } from "./providers"
import {
  buildResolvedModelsForProvider,
  getByokProviderPreset,
  isCliByokProvider,
} from "./providers"

export interface DiscoveredLocalModel {
  id: string
  label: string
  isDefault?: boolean
}

const AI_CLI_STREAM_IPC_CHANNEL = "ai:cli-stream-event"

interface AICliStreamEvent {
  requestId: string
  type: "delta" | "end" | "error"
  deltaType?: "text" | "reasoning"
  delta?: string
  message?: string
}

const formatMessagesForCli = (messages: LocalChatMessage[]): string => {
  if (messages.length === 0) return ""
  if (messages.length === 1 && messages[0]?.role === "user") {
    return messages[0].content
  }
  const history = messages.slice(0, -1)
  const latest = messages.at(-1)!
  const historyText = history
    .map((msg) => `${msg.role === "assistant" ? "Assistant" : "User"}:\n${msg.content}`)
    .join("\n\n")
  return `Conversation history:\n${historyText}\n\nLatest ${latest.role === "assistant" ? "assistant" : "user"} message:\n${latest.content}`
}

async function* streamLocalCliText(
  cli: LocalAICliProtocol,
  options: LocalCompletionOptions,
): AsyncGenerator<LocalStreamDelta> {
  const { model, system, messages, signal } = options
  const ipcRenderer = typeof window !== "undefined" ? window.electron?.ipcRenderer : undefined
  const aiService = ipcServices?.ai

  if (!ipcRenderer || !aiService?.startCliStream) {
    throw new Error(
      `[${model.providerLabel}] Local CLI providers require the Folo desktop app (Electron).`,
    )
  }

  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError")
  }

  const requestId = nanoid()
  const queue: LocalStreamDelta[] = []
  let done = false
  let streamError: Error | null = null
  let notify: (() => void) | null = null

  const wake = () => {
    if (notify) {
      const fn = notify
      notify = null
      fn()
    }
  }

  const handleEvent = (_event: unknown, payload: AICliStreamEvent) => {
    if (!payload || payload.requestId !== requestId) return
    if (payload.type === "delta" && payload.delta) {
      queue.push({
        type: payload.deltaType === "reasoning" ? "reasoning" : "text",
        delta: payload.delta,
      })
      wake()
    } else if (payload.type === "end") {
      done = true
      wake()
    } else if (payload.type === "error") {
      streamError = new Error(
        `[${model.providerLabel}] ${payload.message || "Local CLI execution failed"}`,
      )
      done = true
      wake()
    }
  }

  const handleAbort = () => {
    streamError = new DOMException("The operation was aborted.", "AbortError")
    done = true
    void aiService.abortCliStream?.({ requestId })
    wake()
  }

  const maybeUnsub = ipcRenderer.on(AI_CLI_STREAM_IPC_CHANNEL, handleEvent) as unknown
  const unsubscribeIpc = typeof maybeUnsub === "function" ? (maybeUnsub as () => void) : null
  signal?.addEventListener("abort", handleAbort, { once: true })

  try {
    await aiService.startCliStream({
      requestId,
      cli,
      commandPath: model.baseURL || null,
      model: model.modelName === "default" ? null : model.modelName,
      system,
      prompt: formatMessagesForCli(messages),
    })

    while (true) {
      while (queue.length > 0) {
        const next = queue.shift()
        if (next) yield next
      }

      if (streamError) {
        throw streamError
      }

      if (done) {
        break
      }

      await new Promise<void>((resolve) => {
        notify = resolve
      })
    }
  } finally {
    if (unsubscribeIpc) {
      unsubscribeIpc()
    } else {
      ipcRenderer.removeListener(AI_CLI_STREAM_IPC_CHANNEL, handleEvent)
    }
    signal?.removeEventListener("abort", handleAbort)
    if (!done) {
      void aiService.abortCliStream?.({ requestId })
    }
  }
}

export interface LocalChatMessage {
  role: "user" | "assistant"
  content: string
}

export interface LocalCompletionOptions {
  model: ResolvedLocalModel
  system?: string
  messages: LocalChatMessage[]
  temperature?: number
  maxTokens?: number
  signal?: AbortSignal
}

export type LocalStreamDelta =
  | {
      type: "text"
      delta: string
    }
  | {
      type: "reasoning"
      delta: string
    }

async function readErrorText(response: Response): Promise<string> {
  try {
    const raw = await response.text()
    try {
      const parsed = JSON.parse(raw) as {
        error?: { message?: string } | string
        message?: string
      }
      if (typeof parsed.error === "string") return parsed.error
      if (parsed.error?.message) return parsed.error.message
      if (parsed.message) return parsed.message
    } catch {
      // keep raw
    }
    return raw.slice(0, 400) || `${response.status} ${response.statusText}`
  } catch {
    return `${response.status} ${response.statusText}`
  }
}

async function* parseSSEDataLines(
  response: Response,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  if (!response.body) return
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""

  try {
    while (true) {
      if (signal?.aborted) break
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ""

      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line || !line.startsWith("data:")) continue
        const payload = line.slice(5).trim()
        if (!payload || payload === "[DONE]") continue
        yield payload
      }
    }

    const trailing = buffer.trim()
    if (trailing.startsWith("data:")) {
      const payload = trailing.slice(5).trim()
      if (payload && payload !== "[DONE]") {
        yield payload
      }
    }
  } finally {
    reader.releaseLock()
  }
}

const resolveOpenAIEndpoint = (baseURL: string) => {
  if (/\/chat\/completions$/i.test(baseURL)) return baseURL
  return `${baseURL}/chat/completions`
}

const resolveAnthropicEndpoint = (baseURL: string) => {
  if (/\/messages$/i.test(baseURL)) return baseURL
  if (/\/v1$/i.test(baseURL)) return `${baseURL}/messages`
  return `${baseURL}/v1/messages`
}

const resolveGoogleEndpoint = (baseURL: string, modelName: string, stream: boolean) => {
  const cleanModel = modelName.replace(/^models\//, "")
  const action = stream ? "streamGenerateContent?alt=sse" : "generateContent"
  if (/\/v1(?:beta)?$/i.test(baseURL)) {
    return `${baseURL}/models/${encodeURIComponent(cleanModel)}:${action}`
  }
  return `${baseURL}/v1beta/models/${encodeURIComponent(cleanModel)}:${action}`
}

export async function* streamLocalText(
  options: LocalCompletionOptions,
): AsyncGenerator<LocalStreamDelta> {
  const { model, system, messages, temperature = 0.4, maxTokens, signal } = options

  if (isCliByokProvider(model.providerName)) {
    yield* streamLocalCliText(model.providerName, options)
    return
  }

  if (model.protocol === "google") {
    const url = resolveGoogleEndpoint(model.baseURL, model.modelName, true)
    const contents = messages.map((msg) => ({
      role: msg.role === "assistant" ? "model" : "user",
      parts: [{ text: msg.content }],
    }))

    const body: Record<string, unknown> = {
      contents,
      generationConfig: {
        temperature,
        ...(maxTokens ? { maxOutputTokens: maxTokens } : {}),
      },
    }
    if (system?.trim()) {
      body.systemInstruction = {
        parts: [{ text: system.trim() }],
      }
    }

    const response = await aiFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": model.apiKey,
        ...model.headers,
      },
      body: JSON.stringify(body),
      signal,
    })

    if (!response.ok) {
      throw new Error(
        `[${model.providerLabel}] ${response.status}: ${await readErrorText(response)}`,
      )
    }

    for await (const dataLine of parseSSEDataLines(response, signal)) {
      try {
        const parsed = JSON.parse(dataLine) as {
          candidates?: Array<{
            content?: {
              parts?: Array<{ text?: string; thought?: boolean }>
            }
          }>
        }
        const parts = parsed.candidates?.[0]?.content?.parts ?? []
        for (const part of parts) {
          if (!part.text) continue
          yield {
            type: part.thought ? "reasoning" : "text",
            delta: part.text,
          }
        }
      } catch {
        // Ignore malformed SSE keep-alive lines
      }
    }
    return
  }

  if (model.protocol === "anthropic") {
    const url = resolveAnthropicEndpoint(model.baseURL)
    const body: Record<string, unknown> = {
      model: model.modelName,
      max_tokens: maxTokens ?? 4096,
      temperature,
      stream: true,
      messages: messages.map((msg) => ({
        role: msg.role,
        content: msg.content,
      })),
    }
    if (system?.trim()) {
      body.system = system.trim()
    }

    const response = await aiFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": model.apiKey,
        "anthropic-version": "2023-06-01",
        ...model.headers,
      },
      body: JSON.stringify(body),
      signal,
    })

    if (!response.ok) {
      throw new Error(
        `[${model.providerLabel}] ${response.status}: ${await readErrorText(response)}`,
      )
    }

    for await (const dataLine of parseSSEDataLines(response, signal)) {
      try {
        const parsed = JSON.parse(dataLine) as {
          type?: string
          delta?: {
            type?: string
            text?: string
            thinking?: string
          }
        }
        if (parsed.type === "content_block_delta" && parsed.delta) {
          if (parsed.delta.type === "thinking_delta" && parsed.delta.thinking) {
            yield { type: "reasoning", delta: parsed.delta.thinking }
          } else if (parsed.delta.text) {
            yield { type: "text", delta: parsed.delta.text }
          }
        }
      } catch {
        // Ignore non-JSON SSE events
      }
    }
    return
  }

  // OpenAI & OpenAI-compatible protocol (OpenAI, DeepSeek, OpenRouter, SiliconFlow, Ollama, etc.)
  const url = resolveOpenAIEndpoint(model.baseURL)
  const openAIMessages: Array<{ role: "system" | "user" | "assistant"; content: string }> = []
  if (system?.trim()) {
    openAIMessages.push({ role: "system", content: system.trim() })
  }
  for (const msg of messages) {
    openAIMessages.push({ role: msg.role, content: msg.content })
  }

  const response = await aiFetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${model.apiKey}`,
      ...model.headers,
    },
    body: JSON.stringify({
      model: model.modelName,
      messages: openAIMessages,
      temperature,
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
      stream: true,
    }),
    signal,
  })

  if (!response.ok) {
    throw new Error(`[${model.providerLabel}] ${response.status}: ${await readErrorText(response)}`)
  }

  const contentType = response.headers.get("content-type") || ""
  if (!contentType.includes("text/event-stream") && contentType.includes("application/json")) {
    const json = (await response.json()) as {
      choices?: Array<{
        message?: { content?: string; reasoning_content?: string; reasoning?: string }
      }>
    }
    const msg = json.choices?.[0]?.message
    const reasoning = msg?.reasoning_content || msg?.reasoning
    if (reasoning) {
      yield { type: "reasoning", delta: reasoning }
    }
    if (msg?.content) {
      yield { type: "text", delta: msg.content }
    }
    return
  }

  for await (const dataLine of parseSSEDataLines(response, signal)) {
    try {
      const parsed = JSON.parse(dataLine) as {
        choices?: Array<{
          delta?: {
            content?: string | null
            reasoning_content?: string | null
            reasoning?: string | null
          }
        }>
      }
      const delta = parsed.choices?.[0]?.delta
      if (!delta) continue
      const reasoning = delta.reasoning_content || delta.reasoning
      if (reasoning) {
        yield { type: "reasoning", delta: reasoning }
      }
      if (delta.content) {
        yield { type: "text", delta: delta.content }
      }
    } catch {
      // Ignore non-JSON comments
    }
  }
}

export async function completeLocalText(options: LocalCompletionOptions): Promise<string> {
  let output = ""
  for await (const chunk of streamLocalText(options)) {
    if (chunk.type === "text") {
      output += chunk.delta
    }
  }
  return output.trim()
}

export async function fetchProviderModels(
  providerConfig: UserByokProviderConfig,
): Promise<DiscoveredLocalModel[]> {
  if (isCliByokProvider(providerConfig.provider)) {
    const listModels = ipcServices?.ai?.listLocalCliModels
    if (!listModels) return []
    const models = await listModels({
      cli: providerConfig.provider,
      commandPath: providerConfig.baseURL?.trim() || null,
    })
    return Array.isArray(models) ? models : []
  }

  const preset = getByokProviderPreset(providerConfig.provider)
  const baseURL = (providerConfig.baseURL?.trim() || preset.defaultBaseURL).replace(/\/+$/, "")
  const apiKey = providerConfig.apiKey?.trim() || ""
  const extraHeaders = providerConfig.headers ?? {}

  if (preset.protocol === "google" && !/\/v1(?:\/chat\/completions)?$/i.test(baseURL)) {
    const url = /\/v1(?:beta)?$/i.test(baseURL) ? `${baseURL}/models` : `${baseURL}/v1beta/models`
    const response = await aiFetch(url, {
      method: "GET",
      headers: {
        ...(apiKey ? { "x-goog-api-key": apiKey } : {}),
        ...extraHeaders,
      },
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      throw new Error(`${response.status}: ${await readErrorText(response)}`)
    }
    const json = (await response.json()) as {
      models?: Array<{ name?: string; displayName?: string; supportedGenerationMethods?: string[] }>
    }
    return (json.models ?? [])
      .filter(
        (m) =>
          typeof m.name === "string" &&
          (!m.supportedGenerationMethods ||
            m.supportedGenerationMethods.includes("generateContent")),
      )
      .map((m) => {
        const id = m.name!.replace(/^models\//, "")
        return {
          id,
          label: m.displayName?.trim() || id,
        }
      })
  }

  if (preset.protocol === "anthropic") {
    const url = /\/v1$/i.test(baseURL) ? `${baseURL}/models` : `${baseURL}/v1/models`
    const response = await aiFetch(url, {
      method: "GET",
      headers: {
        ...(apiKey ? { "x-api-key": apiKey } : {}),
        "anthropic-version": "2023-06-01",
        ...extraHeaders,
      },
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      throw new Error(`${response.status}: ${await readErrorText(response)}`)
    }
    const json = (await response.json()) as {
      data?: Array<{ id?: string; display_name?: string }>
    }
    return (json.data ?? [])
      .filter((m) => typeof m.id === "string" && m.id.trim())
      .map((m) => ({
        id: m.id!.trim(),
        label: m.display_name?.trim() || m.id!.trim(),
      }))
  }

  // OpenAI & OpenAI-compatible (/models)
  const trimmedBase = baseURL.replace(/\/chat\/completions$/i, "")
  const url = `${trimmedBase}/models`
  const response = await aiFetch(url, {
    method: "GET",
    headers: {
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...extraHeaders,
    },
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) {
    throw new Error(`${response.status}: ${await readErrorText(response)}`)
  }
  const json = (await response.json()) as {
    data?: Array<{ id?: string; name?: string }>
    models?: Array<{ id?: string; name?: string }>
  }
  const list = json.data ?? json.models ?? []
  const seen = new Set<string>()
  const result: DiscoveredLocalModel[] = []
  for (const item of list) {
    const id = (item.id || item.name || "").trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    result.push({ id, label: item.name?.trim() || id })
  }
  return result
}

export async function testProviderConnection(
  providerConfig: UserByokProviderConfig,
): Promise<{ model: string; latencyMs: number; reply: string }> {
  const resolvedList = buildResolvedModelsForProvider(providerConfig)
  const targetModel = resolvedList[0]
  if (!targetModel) {
    throw new Error("Missing API key")
  }

  const isCli = isCliByokProvider(targetModel.providerName)
  const start = performance.now()
  const reply = await completeLocalText({
    model: targetModel,
    messages: [{ role: "user", content: "Reply with OK only." }],
    temperature: 0,
    maxTokens: 32,
    signal: AbortSignal.timeout(isCli ? 60_000 : 20_000),
  })
  const latencyMs = Math.round(performance.now() - start)

  return {
    model:
      isCli && targetModel.modelName === "default"
        ? targetModel.providerLabel
        : targetModel.modelName,
    latencyMs,
    reply: reply || "OK",
  }
}
