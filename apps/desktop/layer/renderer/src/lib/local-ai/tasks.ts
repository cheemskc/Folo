import { ACTION_LANGUAGE_MAP } from "@follow/shared"
import { getEntry, getEntryIdsByFeedIds, getEntryIdsByView } from "@follow/store/entry/getter"
import { getFeedById } from "@follow/store/feed/getter"
import type { UIMessageChunk } from "ai"
import { nanoid } from "nanoid"

import { getAISettings } from "~/atoms/settings/ai"
import { DEFAULT_ACTION_LANGUAGE, getGeneralSettings } from "~/atoms/settings/general"
import { getAIModelState } from "~/modules/ai-chat/atoms/session"
import type { AIChatContextBlock, BizUIMessage } from "~/modules/ai-chat/store/types"

import type { LocalChatMessage } from "./client"
import { completeLocalText, streamLocalText } from "./client"
import { resolveLocalModel } from "./providers"

const MAX_ARTICLE_TEXT_CHARS = 24_000
const MAX_TIMELINE_ENTRIES = 25
const HTML_TRANSLATION_CHUNK_CHARS = 5_000

export const resolveTargetLanguageLabel = (rawLanguage?: string | null): string => {
  const general = getGeneralSettings()
  const effectiveCode =
    !rawLanguage || rawLanguage === DEFAULT_ACTION_LANGUAGE
      ? general.actionLanguage === DEFAULT_ACTION_LANGUAGE
        ? general.language
        : general.actionLanguage
      : rawLanguage

  const mapped =
    ACTION_LANGUAGE_MAP[effectiveCode as keyof typeof ACTION_LANGUAGE_MAP]?.label || effectiveCode

  const friendlyMap: Record<string, string> = {
    "zh-CN": "Simplified Chinese (简体中文)",
    "zh-TW": "Traditional Chinese (繁體中文)",
    "zh-HK": "Traditional Chinese (繁體中文)",
    en: "English",
    ja: "Japanese (日本語)",
    ko: "Korean (한국어)",
    fr: "French",
    de: "German",
    es: "Spanish",
    pt: "Portuguese",
    ru: "Russian",
  }

  return friendlyMap[effectiveCode] || mapped || "Simplified Chinese (简体中文)"
}

export function htmlToCleanText(html?: string | null, maxChars = MAX_ARTICLE_TEXT_CHARS): string {
  if (!html) return ""
  if (typeof DOMParser !== "undefined") {
    try {
      const doc = new DOMParser().parseFromString(html, "text/html")
      doc.querySelectorAll("script, style, noscript, svg").forEach((el) => el.remove())
      const text = (doc.body?.textContent || "")
        .replace(/\r\n/g, "\n")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
      return text.slice(0, maxChars)
    } catch {
      // Fallback to regex strip below
    }
  }

  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim()
    .slice(0, maxChars)
}

/**
 * 1. Local Article Summary
 */
export async function generateLocalEntrySummary(params: {
  id: string
  language?: string
  target?: "content" | "readabilityContent"
}): Promise<{ data: string }> {
  const model = resolveLocalModel(getAIModelState().selectedModel)
  if (!model) {
    throw new Error("No local BYOK AI provider configured")
  }

  const entry = getEntry(params.id)
  if (!entry) {
    return { data: "" }
  }

  const rawHtml =
    params.target === "readabilityContent"
      ? entry.readabilityContent || entry.content || entry.description
      : entry.content || entry.readabilityContent || entry.description

  const cleanText = htmlToCleanText(rawHtml)
  if (!cleanText && !entry.title) {
    return { data: "" }
  }

  const targetLang = resolveTargetLanguageLabel(params.language)
  const { personalizePrompt } = getAISettings()

  const systemPrompt = [
    `You are an expert reading assistant inside Folo RSS Reader.`,
    `Summarize the provided article accurately and concisely in ${targetLang}.`,
    `Output clean Markdown: start with a 1-2 sentence core takeaway, followed by 3-5 concise bullet points covering key facts, arguments, or conclusions.`,
    `Do not add meta preambles like "Here is a summary". Keep technical terms accurate.`,
    personalizePrompt?.trim() ? `User preference: ${personalizePrompt.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n")

  const userPrompt = [
    entry.title ? `Title: ${entry.title}` : "",
    entry.author ? `Author: ${entry.author}` : "",
    `Content:\n${cleanText}`,
  ]
    .filter(Boolean)
    .join("\n\n")

  const summary = await completeLocalText({
    model,
    system: systemPrompt,
    messages: [{ role: "user", content: userPrompt }],
    temperature: 0.3,
  })

  return { data: summary }
}

function extractJsonObject<T>(raw: string): T | null {
  const trimmed = raw.trim()
  const fenceStripped = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim()

  for (const candidate of [fenceStripped, trimmed]) {
    try {
      return JSON.parse(candidate) as T
    } catch {
      const startObj = candidate.indexOf("{")
      const endObj = candidate.lastIndexOf("}")
      if (startObj !== -1 && endObj > startObj) {
        try {
          return JSON.parse(candidate.slice(startObj, endObj + 1)) as T
        } catch {
          // try array next
        }
      }
      const startArr = candidate.indexOf("[")
      const endArr = candidate.lastIndexOf("]")
      if (startArr !== -1 && endArr > startArr) {
        try {
          return JSON.parse(candidate.slice(startArr, endArr + 1)) as T
        } catch {
          // ignore
        }
      }
    }
  }
  return null
}

const TRANSLATABLE_BLOCK_SELECTOR = "p, h1, h2, h3, h4, h5, h6, li, blockquote, figcaption"
const NESTED_BLOCK_SELECTOR = "p, h1, h2, h3, h4, h5, h6, ul, ol, table, pre, blockquote, figure"
const EXCLUDED_ANCESTOR_SELECTOR = "pre, code, script, style, svg, math, kbd"

async function translateHtmlContent(params: {
  html: string
  targetLang: string
  mode: "bilingual" | "translation-only"
}): Promise<string> {
  const { html, targetLang, mode } = params
  const model = resolveLocalModel(getAIModelState().selectedModel)
  if (!model || !html.trim()) return html

  if (typeof DOMParser === "undefined") {
    const plain = await completeLocalText({
      model,
      system: `Translate the following HTML into ${targetLang}. Preserve HTML tags, links, images, and code blocks. Return ONLY the translated HTML without code fences.`,
      messages: [{ role: "user", content: html.slice(0, MAX_ARTICLE_TEXT_CHARS) }],
      temperature: 0.2,
    })
    return plain || html
  }

  const doc = new DOMParser().parseFromString(html, "text/html")
  const candidates = Array.from(doc.body.querySelectorAll(TRANSLATABLE_BLOCK_SELECTOR)).filter(
    (el) => {
      if (el.closest(EXCLUDED_ANCESTOR_SELECTOR)) return false
      if (el.querySelector(NESTED_BLOCK_SELECTOR)) return false
      const text = (el.textContent || "").trim()
      return text.length >= 2
    },
  )

  if (candidates.length === 0) {
    const bodyText = (doc.body.textContent || "").trim()
    if (!bodyText) return html
    const translated = await completeLocalText({
      model,
      system: `Translate the following text accurately into ${targetLang}. Output ONLY the translated text.`,
      messages: [{ role: "user", content: bodyText.slice(0, MAX_ARTICLE_TEXT_CHARS) }],
      temperature: 0.2,
    })
    if (!translated) return html
    return mode === "bilingual"
      ? `${html}<p>${escapeHtml(translated)}</p>`
      : `<p>${escapeHtml(translated)}</p>`
  }

  // Group paragraphs into chunks so long articles translate reliably within token limits
  const chunks: Array<Array<{ index: number; text: string }>> = []
  let currentChunk: Array<{ index: number; text: string }> = []
  let currentChars = 0

  candidates.forEach((el, index) => {
    const text = (el.textContent || "").replace(/\s+/g, " ").trim()
    if (currentChunk.length > 0 && currentChars + text.length > HTML_TRANSLATION_CHUNK_CHARS) {
      chunks.push(currentChunk)
      currentChunk = []
      currentChars = 0
    }
    currentChunk.push({ index, text })
    currentChars += text.length
  })
  if (currentChunk.length > 0) {
    chunks.push(currentChunk)
  }

  const translatedByIndex = new Map<number, string>()

  for (const chunk of chunks) {
    const inputMap: Record<string, string> = {}
    for (const item of chunk) {
      inputMap[String(item.index)] = item.text
    }

    const rawResponse = await completeLocalText({
      model,
      system: [
        `You are a professional translator.`,
        `Translate each JSON string value into ${targetLang}.`,
        `Keep technical terms, proper nouns, URLs, and inline code accurate.`,
        `Return ONLY a valid JSON object mapping the exact same numeric string keys to their translated strings.`,
      ].join(" "),
      messages: [{ role: "user", content: JSON.stringify(inputMap) }],
      temperature: 0.2,
    })

    const parsed = extractJsonObject<Record<string, string>>(rawResponse)
    if (parsed && typeof parsed === "object") {
      for (const item of chunk) {
        const val = parsed[String(item.index)]
        if (typeof val === "string" && val.trim()) {
          translatedByIndex.set(item.index, val.trim())
        }
      }
    }
  }

  candidates.forEach((el, index) => {
    const translated = translatedByIndex.get(index)
    if (!translated) return
    const originalText = (el.textContent || "").trim()
    if (translated === originalText) return

    if (mode === "translation-only") {
      // If paragraph contains images, keep images and replace text nodes or append cleanly
      if (el.querySelector("img, video, iframe")) {
        const p = doc.createElement("p")
        p.textContent = translated
        el.insertAdjacentElement("afterend", p)
      } else {
        el.textContent = translated
      }
      return
    }

    // Bilingual mode: preserve original element (including links/images) and show translation right below
    const tag = el.tagName.toLowerCase()
    if (tag === "li" || tag === "figcaption" || /^h[1-6]$/.test(tag)) {
      const br = doc.createElement("br")
      const span = doc.createElement("span")
      span.setAttribute("style", "opacity:0.86;font-weight:normal;")
      span.textContent = translated
      el.append(br, span)
    } else {
      const transBlock = doc.createElement("p")
      transBlock.setAttribute("style", "opacity:0.88;margin-top:0.35em;")
      transBlock.textContent = translated
      el.insertAdjacentElement("afterend", transBlock)
    }
  })

  return doc.body.innerHTML
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

/**
 * 2. Local Batch & Full-Article Translation (NDJSON Response matching api().ai.translationBatch)
 */
export async function createLocalTranslationBatchResponse(request: {
  ids: string[]
  language: string
  fields: string
  mode?: "bilingual" | "translation-only"
}): Promise<Response> {
  const model = resolveLocalModel(getAIModelState().selectedModel)
  if (!model) {
    throw new Error("No local BYOK AI provider configured")
  }

  const requestedFields = request.fields
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean)
  const targetLang = resolveTargetLanguageLabel(request.language)
  const mode = request.mode ?? "bilingual"
  const encoder = new TextEncoder()

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        // First batch short metadata fields (title, description) across all ids in one fast LLM call
        const wantsTitle = requestedFields.includes("title")
        const wantsDesc = requestedFields.includes("description")
        const wantsContent = requestedFields.includes("content")
        const wantsReadability = requestedFields.includes("readabilityContent")

        const shortBatchInput: Array<{ id: string; title?: string; description?: string }> = []
        for (const id of request.ids) {
          const entry = getEntry(id)
          if (!entry) continue
          const item: { id: string; title?: string; description?: string } = { id }
          if (wantsTitle && entry.title?.trim()) {
            item.title = entry.title.trim()
          }
          if (wantsDesc && entry.description?.trim()) {
            item.description = htmlToCleanText(entry.description, 600)
          }
          if (item.title || item.description) {
            shortBatchInput.push(item)
          }
        }

        const shortTranslations = new Map<string, { title?: string; description?: string }>()

        if (shortBatchInput.length > 0) {
          const rawShort = await completeLocalText({
            model,
            system: [
              `You are a precise RSS feed translator.`,
              `Translate the "title" and "description" fields of each item in the JSON array into ${targetLang}.`,
              `Keep each item's "id" unchanged. Return ONLY a valid JSON array of objects: [{"id":"...","title":"...","description":"..."}].`,
            ].join(" "),
            messages: [{ role: "user", content: JSON.stringify(shortBatchInput) }],
            temperature: 0.2,
          })

          const parsedList =
            extractJsonObject<Array<{ id: string; title?: string; description?: string }>>(rawShort)
          if (Array.isArray(parsedList)) {
            for (const item of parsedList) {
              if (item && typeof item.id === "string") {
                shortTranslations.set(item.id, {
                  title: typeof item.title === "string" ? item.title.trim() : undefined,
                  description:
                    typeof item.description === "string" ? item.description.trim() : undefined,
                })
              }
            }
          }
        }

        for (const id of request.ids) {
          const entry = getEntry(id)
          if (!entry) continue

          const data: Record<string, string> = {}
          const shortItem = shortTranslations.get(id)
          if (shortItem?.title) data.title = shortItem.title
          if (shortItem?.description) data.description = shortItem.description

          if (wantsContent && entry.content?.trim()) {
            data.content = await translateHtmlContent({
              html: entry.content,
              targetLang,
              mode,
            })
          }

          if (wantsReadability && entry.readabilityContent?.trim()) {
            data.readabilityContent = await translateHtmlContent({
              html: entry.readabilityContent,
              targetLang,
              mode,
            })
          }

          const line = `${JSON.stringify({ id, data })}\n`
          controller.enqueue(encoder.encode(line))
        }

        controller.close()
      } catch (error) {
        controller.error(error)
      }
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
    },
  })
}

/**
 * 3. Local Chat Session Title Generation
 */
export async function generateLocalChatTitle(params: {
  chatId?: string
  messages: Array<{ role: string; content: string }>
}): Promise<{ title: string }> {
  const model = resolveLocalModel(getAIModelState().selectedModel)
  if (!model) {
    throw new Error("No local BYOK AI provider configured")
  }

  const transcript = params.messages
    .filter((m) => m.content?.trim())
    .slice(0, 4)
    .map((m) => `${m.role.toUpperCase()}: ${m.content.slice(0, 400)}`)
    .join("\n")

  if (!transcript) {
    return { title: "New Chat" }
  }

  const title = await completeLocalText({
    model,
    system:
      "Generate a short, clear chat title (max 18 characters in Chinese or max 6 words in English) matching the language of the conversation. Output ONLY the plain title without quotes or punctuation at the end.",
    messages: [{ role: "user", content: transcript }],
    temperature: 0.3,
    maxTokens: 40,
  })

  const cleaned = title.replace(/^["'《「【]+|["'》」】。.\s]+$/g, "").trim()
  return { title: cleaned || "AI Chat" }
}

function buildContextPromptFromBlocks(blocks: AIChatContextBlock[]): string {
  const activeBlocks = blocks.filter((b) => !b.disabled)
  if (activeBlocks.length === 0) return ""

  const unreadOnly = activeBlocks.some((b) => b.type === "unreadOnly" && b.value === "true")
  const sections: string[] = []

  for (const block of activeBlocks) {
    if (block.type === "mainEntry" && block.value) {
      const entry = getEntry(block.value)
      if (entry) {
        const feed = entry.feedId ? getFeedById(entry.feedId) : undefined
        const body = htmlToCleanText(
          entry.readabilityContent || entry.content || entry.description,
          18_000,
        )
        sections.push(
          [
            `### Current Article Context`,
            `- Title: ${entry.title || "Untitled"}`,
            feed?.title ? `- Feed: ${feed.title}` : "",
            entry.author ? `- Author: ${entry.author}` : "",
            entry.url ? `- URL: ${entry.url}` : "",
            entry.publishedAt ? `- Published: ${entry.publishedAt.toISOString()}` : "",
            `\nArticle Content:\n${body}`,
          ]
            .filter(Boolean)
            .join("\n"),
        )
      }
    } else if (block.type === "mainFeed" && block.value) {
      const feedIds = block.value
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
      const feedTitles = feedIds
        .map((id) => getFeedById(id)?.title)
        .filter(Boolean)
        .join(", ")
      let entryIds = getEntryIdsByFeedIds(feedIds) ?? []
      if (unreadOnly) {
        entryIds = entryIds.filter((id) => !getEntry(id)?.read)
      }
      const summaries = formatTimelineEntriesForContext(entryIds.slice(0, MAX_TIMELINE_ENTRIES))
      if (summaries) {
        sections.push(
          `### Selected Feed Entries${feedTitles ? ` (${feedTitles})` : ""}\n${summaries}`,
        )
      }
    } else if (block.type === "mainView" && block.value !== "") {
      const hasSpecificFeedOrEntry = activeBlocks.some(
        (b) => b.type === "mainEntry" || b.type === "mainFeed",
      )
      if (!hasSpecificFeedOrEntry) {
        const viewNum = Number(block.value)
        if (!Number.isNaN(viewNum)) {
          let entryIds = getEntryIdsByView(viewNum, false) ?? []
          if (unreadOnly) {
            entryIds = entryIds.filter((id) => !getEntry(id)?.read)
          }
          const summaries = formatTimelineEntriesForContext(entryIds.slice(0, MAX_TIMELINE_ENTRIES))
          if (summaries) {
            sections.push(`### Current Timeline Entries\n${summaries}`)
          }
        }
      }
    }
  }

  return sections.join("\n\n")
}

function formatTimelineEntriesForContext(entryIds: string[]): string {
  const items: string[] = []
  for (const id of entryIds) {
    const entry = getEntry(id)
    if (!entry) continue
    const feed = entry.feedId ? getFeedById(entry.feedId) : undefined
    const snippet = htmlToCleanText(entry.description || entry.content, 450)
    items.push(
      [
        `- **${entry.title || "Untitled"}**`,
        feed?.title ? `  Source: ${feed.title}` : "",
        entry.url ? `  Link: ${entry.url}` : "",
        entry.publishedAt ? `  Date: ${entry.publishedAt.toISOString().slice(0, 16)}` : "",
        snippet ? `  Excerpt: ${snippet}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    )
  }
  return items.join("\n\n")
}

function extractMessageTextAndBlocks(messages: BizUIMessage[]): {
  chatMessages: LocalChatMessage[]
  latestBlocks: AIChatContextBlock[]
} {
  const chatMessages: LocalChatMessage[] = []
  let latestBlocks: AIChatContextBlock[] = []

  for (const msg of messages) {
    if (msg.role !== "user" && msg.role !== "assistant") continue
    const textChunks: string[] = []

    for (const part of msg.parts ?? []) {
      if (part.type === "text" && part.text) {
        textChunks.push(part.text)
      } else if (part.type === "data-rich-text" && part.data?.text) {
        textChunks.push(part.data.text)
      } else if (part.type === "data-block" && Array.isArray(part.data) && part.data.length > 0) {
        latestBlocks = part.data
      }
    }

    const combined = textChunks.join("\n").trim()
    if (combined) {
      chatMessages.push({
        role: msg.role,
        content: combined,
      })
    }
  }

  return { chatMessages, latestBlocks }
}

/**
 * 4. Local Streaming Chat Transport Handler (emits AI SDK v7 UIMessageChunk SSE stream)
 */
export function createLocalChatResponse(params: {
  messages: BizUIMessage[]
  selectedModel?: string | null
  scene?: string
  signal?: AbortSignal
}): Response {
  const model = resolveLocalModel(params.selectedModel ?? getAIModelState().selectedModel)
  if (!model) {
    throw new Error("No local BYOK AI provider configured. Add your API key in Settings -> AI.")
  }

  const { chatMessages, latestBlocks } = extractMessageTextAndBlocks(params.messages)
  const contextSection = buildContextPromptFromBlocks(latestBlocks)
  const aiSettings = getAISettings()
  const targetLang = resolveTargetLanguageLabel()

  const systemPrompt = [
    `You are Folo AI, an intelligent, insightful personal reading assistant integrated into the user's RSS reader.`,
    `Prefer responding in ${targetLang} unless the user explicitly asks in another language.`,
    `Use clear Markdown formatting (headings, bullet points, bold highlights, and links when citing entries from the context).`,
    params.scene === "timeline-summary" && aiSettings.aiTimelinePrompt?.trim()
      ? `Timeline summary instruction: ${aiSettings.aiTimelinePrompt.trim()}`
      : "",
    aiSettings.personalizePrompt?.trim()
      ? `User personalization instruction: ${aiSettings.personalizePrompt.trim()}`
      : "",
    contextSection ? `\n--- Reference Context ---\n${contextSection}` : "",
  ]
    .filter(Boolean)
    .join("\n\n")

  const isFirstTurn = chatMessages.filter((m) => m.role === "user").length <= 1
  const encoder = new TextEncoder()

  const encodeChunk = (chunk: UIMessageChunk | Record<string, unknown>) =>
    encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`)

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const messageId = `msg-${nanoid(12)}`
      const reasoningPartId = `reasoning-${nanoid(8)}`
      const textPartId = `text-${nanoid(8)}`
      let reasoningStarted = false
      let reasoningEnded = false
      let textStarted = false
      let assistantReply = ""

      try {
        controller.enqueue(encodeChunk({ type: "start", messageId }))

        for await (const delta of streamLocalText({
          model,
          system: systemPrompt,
          messages:
            chatMessages.length > 0
              ? chatMessages
              : [{ role: "user", content: "Summarize the current context." }],
          temperature: 0.5,
          signal: params.signal,
        })) {
          if (delta.type === "reasoning") {
            if (!reasoningStarted) {
              reasoningStarted = true
              controller.enqueue(encodeChunk({ type: "reasoning-start", id: reasoningPartId }))
            }
            controller.enqueue(
              encodeChunk({
                type: "reasoning-delta",
                id: reasoningPartId,
                delta: delta.delta,
              }),
            )
          } else if (delta.type === "text") {
            if (reasoningStarted && !reasoningEnded) {
              reasoningEnded = true
              controller.enqueue(encodeChunk({ type: "reasoning-end", id: reasoningPartId }))
            }
            if (!textStarted) {
              textStarted = true
              controller.enqueue(encodeChunk({ type: "text-start", id: textPartId }))
            }
            assistantReply += delta.delta
            controller.enqueue(
              encodeChunk({
                type: "text-delta",
                id: textPartId,
                delta: delta.delta,
              }),
            )
          }
        }

        if (reasoningStarted && !reasoningEnded) {
          controller.enqueue(encodeChunk({ type: "reasoning-end", id: reasoningPartId }))
        }
        if (textStarted) {
          controller.enqueue(encodeChunk({ type: "text-end", id: textPartId }))
        }

        if (isFirstTurn && assistantReply.trim() && !params.signal?.aborted) {
          try {
            const firstUserText = chatMessages[0]?.content || ""
            const { title } = await generateLocalChatTitle({
              chatId: messageId,
              messages: [
                { role: "user", content: firstUserText },
                { role: "assistant", content: assistantReply.slice(0, 500) },
              ],
            })
            if (title) {
              controller.enqueue(
                encodeChunk({
                  type: "data-generated-title",
                  data: title,
                }),
              )
            }
          } catch {
            // Non-fatal if title generation fails
          }
        }

        controller.enqueue(
          encodeChunk({
            type: "finish",
            finishReason: "stop",
            messageMetadata: {
              providerType: "byok",
              model: model.modelName,
            },
          }),
        )
        controller.enqueue(encoder.encode("data: [DONE]\n\n"))
        controller.close()
      } catch (error) {
        if (params.signal?.aborted) {
          controller.close()
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        controller.enqueue(
          encodeChunk({
            type: "error",
            errorText: message,
          }),
        )
        controller.close()
      }
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  })
}
