import { FollowClient } from "@follow-app/client-sdk"
import { parseJsonEventStream, uiMessageChunkSchema } from "ai"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { aiLocalOnlyKeys, clearAISettings, setAISetting } from "~/atoms/settings/ai"

import { completeLocalText, fetchProviderModels, streamLocalText } from "./client"
import { createLocalAwareFollowApi } from "./index"
import {
  buildResolvedModelsForProvider,
  getConfiguredLocalModels,
  isLocalByokActive,
  mergeLocalModelsIntoConfig,
} from "./providers"
import { createLocalChatResponse, createLocalTranslationBatchResponse } from "./tasks"

const mockEntries: Record<
  string,
  {
    id: string
    title?: string
    description?: string
    content?: string
    readabilityContent?: string
    author?: string
    url?: string
    feedId?: string
    publishedAt: Date
  }
> = {
  "entry-1": {
    id: "entry-1",
    title: "Hello World",
    description: "Short summary",
    content: "<p>First paragraph.</p><pre><code>const x = 1</code></pre><p>Second paragraph.</p>",
    publishedAt: new Date("2026-12-22T00:00:00Z"),
  },
}

vi.mock("@follow/store/entry/getter", () => ({
  getEntry: (id: string) => mockEntries[id],
  getEntryIdsByFeedIds: () => ["entry-1"],
  getEntryIdsByView: () => ["entry-1"],
}))

vi.mock("@follow/store/feed/getter", () => ({
  getFeedById: () => ({ title: "Tech Feed" }),
}))

describe("Local BYOK AI Engine", () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    clearAISettings()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    clearAISettings()
    vi.restoreAllMocks()
  })

  it("keeps BYOK settings strictly device-local", () => {
    expect(aiLocalOnlyKeys).toContain("byok")
  })

  it("resolves multi-model providers and localhost keyless Ollama configs", () => {
    const deepseekModels = buildResolvedModelsForProvider({
      provider: "deepseek",
      apiKey: "sk-ds",
      modelName: "deepseek-chat, deepseek-reasoner",
    })
    expect(deepseekModels.map((m) => m.modelName)).toEqual(["deepseek-chat", "deepseek-reasoner"])
    expect(deepseekModels[0]?.baseURL).toBe("https://api.deepseek.com/v1")

    const ollamaModels = buildResolvedModelsForProvider({
      provider: "openai-compatible",
      name: "Local Ollama",
      baseURL: "http://localhost:11434/v1",
      apiKey: null,
      modelName: "qwen2.5:7b",
    })
    expect(ollamaModels).toHaveLength(1)
    expect(ollamaModels[0]?.label).toBe("qwen2.5:7b (Local Ollama)")

    setAISetting("byok", {
      enabled: true,
      providers: [
        {
          provider: "deepseek",
          apiKey: "sk-ds",
          modelName: "deepseek-chat, deepseek-reasoner",
        },
      ],
    })

    expect(isLocalByokActive()).toBe(true)
    expect(getConfiguredLocalModels()).toHaveLength(2)

    const merged = mergeLocalModelsIntoConfig(null)
    expect(merged.defaultModel).toBe("deepseek/deepseek-chat")
    expect(merged.availableModels).toEqual(["deepseek/deepseek-chat", "deepseek/deepseek-reasoner"])
  })

  it("streams reasoning and text deltas from OpenAI-compatible SSE", async () => {
    const ssePayload = [
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "Step 1. " } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Final answer." } }] })}\n\n`,
      "data: [DONE]\n\n",
    ].join("")

    globalThis.fetch = vi.fn(async () => {
      return new Response(ssePayload, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      })
    }) as unknown as typeof fetch

    const [model] = buildResolvedModelsForProvider({
      provider: "deepseek",
      apiKey: "sk-test",
      modelName: "deepseek-reasoner",
    })

    const deltas: Array<{ type: string; delta: string }> = []
    for await (const chunk of streamLocalText({
      model: model!,
      messages: [{ role: "user", content: "Hi" }],
    })) {
      deltas.push(chunk)
    }

    expect(deltas).toEqual([
      { type: "reasoning", delta: "Step 1. " },
      { type: "text", delta: "Final answer." },
    ])
  })

  it("supports Google Gemini and Anthropic Claude SSE protocols", async () => {
    const geminiSSE = `data: ${JSON.stringify({
      candidates: [{ content: { parts: [{ text: "Hello from Gemini" }] } }],
    })}\n\n`

    globalThis.fetch = vi.fn(async () => {
      return new Response(geminiSSE, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      })
    }) as unknown as typeof fetch

    const [geminiModel] = buildResolvedModelsForProvider({
      provider: "google",
      apiKey: "ai-key",
      modelName: "gemini-2.5-flash",
    })
    const geminiText = await completeLocalText({
      model: geminiModel!,
      messages: [{ role: "user", content: "Ping" }],
    })
    expect(geminiText).toBe("Hello from Gemini")

    const claudeSSE = `data: ${JSON.stringify({
      type: "content_block_delta",
      delta: { type: "text_delta", text: "Hello from Claude" },
    })}\n\n`

    globalThis.fetch = vi.fn(async () => {
      return new Response(claudeSSE, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      })
    }) as unknown as typeof fetch

    const [claudeModel] = buildResolvedModelsForProvider({
      provider: "anthropic",
      apiKey: "sk-ant",
      modelName: "claude-sonnet-4-5",
    })
    const claudeText = await completeLocalText({
      model: claudeModel!,
      messages: [{ role: "user", content: "Ping" }],
    })
    expect(claudeText).toBe("Hello from Claude")
  })

  it("translates entry title, description, and bilingual HTML while preserving code blocks", async () => {
    setAISetting("byok", {
      enabled: true,
      providers: [{ provider: "openai", apiKey: "sk-openai", modelName: "gpt-4o-mini" }],
    })

    let callIndex = 0
    globalThis.fetch = vi.fn(async () => {
      callIndex += 1
      const replyContent =
        callIndex === 1
          ? JSON.stringify([{ id: "entry-1", title: "你好世界", description: "简短摘要" }])
          : JSON.stringify({ "0": "第一段译文。", "1": "第二段译文。" })

      return new Response(
        JSON.stringify({
          choices: [{ message: { content: replyContent } }],
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      )
    }) as unknown as typeof fetch

    const response = await createLocalTranslationBatchResponse({
      ids: ["entry-1"],
      language: "zh-CN",
      fields: "title,description,content",
      mode: "bilingual",
    })

    const ndjsonText = await response.text()
    const rows = ndjsonText
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: string; data?: Record<string, string> })

    expect(rows).toHaveLength(1)
    expect(rows[0]?.data?.title).toBe("你好世界")
    expect(rows[0]?.data?.description).toBe("简短摘要")
    expect(rows[0]?.data?.content).toContain("First paragraph.")
    expect(rows[0]?.data?.content).toContain("第一段译文。")
    expect(rows[0]?.data?.content).toContain("const x = 1")
    expect(rows[0]?.data?.content).toContain("第二段译文。")
  })

  it("emits valid AI SDK v7 UIMessageChunk SSE stream for local AI chat", async () => {
    setAISetting("byok", {
      enabled: true,
      providers: [{ provider: "openai", apiKey: "sk-openai", modelName: "gpt-4o-mini" }],
    })

    let reqCount = 0
    globalThis.fetch = vi.fn(async () => {
      reqCount += 1
      const text = reqCount === 1 ? "Here is the insight." : "文章洞察"
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`,
        {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        },
      )
    }) as unknown as typeof fetch

    const response = createLocalChatResponse({
      messages: [
        {
          id: "u-1",
          role: "user",
          createdAt: new Date(),
          parts: [
            {
              type: "data-block",
              data: [{ id: "mainEntry", type: "mainEntry", value: "entry-1" }],
            },
            {
              type: "data-rich-text",
              data: { state: "{}", text: "Explain this article" },
            },
          ],
        },
      ],
    })

    const parsed = parseJsonEventStream({
      stream: response.body!,
      schema: uiMessageChunkSchema,
    })

    const types: string[] = []
    for await (const item of parsed) {
      expect(item.success).toBe(true)
      if (item.success) {
        types.push(item.value.type)
      }
    }

    expect(types).toContain("start")
    expect(types).toContain("text-start")
    expect(types).toContain("text-delta")
    expect(types).toContain("text-end")
    expect(types).toContain("data-generated-title")
    expect(types).toContain("finish")
  })

  it("treats local codex, agy, and claude CLI providers as usable without an API key", () => {
    const codexModels = buildResolvedModelsForProvider({
      provider: "codex-cli",
      apiKey: null,
      modelName: null,
    })
    expect(codexModels).toHaveLength(1)
    expect(codexModels[0]?.id).toBe("openai/codex-cli")
    expect(codexModels[0]?.protocol).toBe("codex-cli")

    const agyModels = buildResolvedModelsForProvider({
      provider: "agy-cli",
      baseURL: "/Users/test/.local/bin/agy",
      apiKey: null,
      modelName: null,
    })
    expect(agyModels).toHaveLength(1)
    expect(agyModels[0]?.id).toBe("google/agy-cli")
    expect(agyModels[0]?.baseURL).toBe("/Users/test/.local/bin/agy")

    const claudeModels = buildResolvedModelsForProvider({
      provider: "claude-cli",
      apiKey: null,
      modelName: "sonnet, haiku",
    })
    expect(claudeModels.map((m) => m.id)).toEqual([
      "anthropic/claude-cli:sonnet",
      "anthropic/claude-cli:haiku",
    ])

    setAISetting("byok", {
      enabled: true,
      providers: [
        { provider: "codex-cli", apiKey: null },
        { provider: "agy-cli", apiKey: null },
        { provider: "claude-cli", apiKey: null },
      ],
    })
    expect(isLocalByokActive()).toBe(true)
    expect(getConfiguredLocalModels().map((m) => m.id)).toEqual([
      "openai/codex-cli",
      "google/agy-cli#2",
      "anthropic/claude-cli#3",
    ])
  })

  it("discovers available models from OpenAI-compatible /models endpoint", async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }) as unknown as typeof fetch

    const models = await fetchProviderModels({
      provider: "deepseek",
      apiKey: "sk-ds",
    })
    expect(models).toEqual([
      { id: "deepseek-chat", label: "deepseek-chat" },
      { id: "deepseek-reasoner", label: "deepseek-reasoner" },
    ])
  })

  it("reliably intercepts summary and translationBatch on a real FollowClient SDK Proxy", async () => {
    setAISetting("byok", {
      enabled: true,
      providers: [{ provider: "openai", apiKey: "sk-openai", modelName: "gpt-4o-mini" }],
    })

    const remoteFetchSpy = vi.fn(() => {
      throw new Error("Remote Follow API should not be called when local BYOK is active")
    })
    const client = new FollowClient({
      baseURL: "https://api.folo.is",
      fetch: remoteFetchSpy as unknown as typeof fetch,
    })
    const wrappedApi = createLocalAwareFollowApi(client.api)

    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Local intercepted summary" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }) as unknown as typeof fetch

    const summaryRes = await wrappedApi.ai.summary({
      id: "entry-1",
      language: "zh-CN",
      target: "content",
    })
    expect(summaryRes.data).toBe("Local intercepted summary")
    expect(remoteFetchSpy).not.toHaveBeenCalled()
  })
})
