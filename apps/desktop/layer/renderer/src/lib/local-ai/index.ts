import type { FollowClient } from "@follow-app/client-sdk"

import type { BizUIMessage } from "~/modules/ai-chat/store/types"

import {
  getConfiguredLocalModels,
  isLocalByokActive,
  mergeLocalModelsIntoConfig,
} from "./providers"
import {
  createLocalChatResponse,
  createLocalTranslationBatchResponse,
  generateLocalChatTitle,
  generateLocalEntrySummary,
} from "./tasks"

export * from "./client"
export * from "./fetch"
export * from "./providers"
export * from "./tasks"

const isLocalModelId = (modelId?: string | null): boolean => {
  if (!modelId) return false
  return getConfiguredLocalModels().some((m) => m.id === modelId)
}

/**
 * Wraps `followClient.api.ai` so summary, translationBatch, summaryTitle, and model config
 * seamlessly execute locally using the user's configured BYOK provider whenever enabled.
 */
export function installLocalAIInterceptor(followClient: FollowClient): void {
  const originalAI = followClient.api.ai
  const originalConfig = originalAI.config.bind(originalAI)
  const originalSummary = originalAI.summary.bind(originalAI)
  const originalTranslationBatch = originalAI.translationBatch.bind(originalAI)
  const originalSummaryTitle = originalAI.summaryTitle.bind(originalAI)

  originalAI.config = async (...args) => {
    try {
      const remoteConfig = await originalConfig(...args)
      return mergeLocalModelsIntoConfig(remoteConfig)
    } catch (error) {
      if (isLocalByokActive()) {
        return mergeLocalModelsIntoConfig(null)
      }
      throw error
    }
  }

  originalAI.summary = async (params, options) => {
    if (isLocalByokActive()) {
      const result = await generateLocalEntrySummary(params)
      return { code: 0, data: result.data } as Awaited<ReturnType<typeof originalSummary>>
    }
    return originalSummary(params, options)
  }

  originalAI.translationBatch = async (params, options) => {
    if (isLocalByokActive()) {
      const response = await createLocalTranslationBatchResponse(params)
      return response as unknown as Awaited<ReturnType<typeof originalTranslationBatch>>
    }
    return originalTranslationBatch(params, options)
  }

  originalAI.summaryTitle = async (params, options) => {
    if (isLocalByokActive()) {
      const result = await generateLocalChatTitle(params)
      return result as Awaited<ReturnType<typeof originalSummaryTitle>>
    }
    return originalSummaryTitle(params, options)
  }
}

/**
 * Custom fetch function for `ExtendChatTransport`: intercepts `/ai/chat` requests when local BYOK
 * is active (or a local BYOK model is selected), falling back to standard `fetch` otherwise.
 */
export function createLocalAwareChatFetch(): typeof fetch {
  return async (input, init) => {
    if (isLocalByokActive() && init?.body && typeof init.body === "string") {
      try {
        const parsed = JSON.parse(init.body) as {
          messages?: BizUIMessage[]
          model?: string
          scene?: string
        }
        const selected = parsed.model
        // Route locally if no specific server-only model was explicitly selected, or if a local model was selected
        if (!selected || isLocalModelId(selected) || isLocalByokActive()) {
          return createLocalChatResponse({
            messages: parsed.messages ?? [],
            selectedModel: selected,
            scene: parsed.scene,
            signal: init.signal ?? undefined,
          })
        }
      } catch (error) {
        console.error("[local-ai] Failed to handle chat stream locally:", error)
        throw error
      }
    }

    return fetch(input, init)
  }
}
