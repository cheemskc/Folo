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
 * Wraps `followClient.api` in a Proxy so `ai.summary`, `ai.translationBatch`, `ai.summaryTitle`,
 * and `ai.config` execute locally using the user's configured BYOK/CLI provider whenever enabled.
 * Note: `@follow-app/client-sdk` implements `client.api` and `client.api.ai` as ES6 Proxies that
 * generate route functions on every property access and ignore direct property assignments, so a
 * wrapping Proxy is required to reliably intercept calls.
 */
export function createLocalAwareFollowApi(api: FollowClient["api"]): FollowClient["api"] {
  const originalAI = api.ai

  const wrappedAI = new Proxy(originalAI, {
    get(target, prop, receiver) {
      if (prop === "config") {
        return async (...args: Parameters<FollowClient["api"]["ai"]["config"]>) => {
          try {
            const remoteConfig = await target.config(...args)
            return mergeLocalModelsIntoConfig(remoteConfig)
          } catch (error) {
            if (isLocalByokActive()) {
              return mergeLocalModelsIntoConfig(null)
            }
            throw error
          }
        }
      }

      if (prop === "summary") {
        return async (
          params: Parameters<FollowClient["api"]["ai"]["summary"]>[0],
          options?: Parameters<FollowClient["api"]["ai"]["summary"]>[1],
        ) => {
          if (isLocalByokActive()) {
            const result = await generateLocalEntrySummary(params)
            return {
              code: 0,
              data: result.data,
            } as Awaited<ReturnType<FollowClient["api"]["ai"]["summary"]>>
          }
          return target.summary(params, options)
        }
      }

      if (prop === "translationBatch") {
        return async (
          params: Parameters<FollowClient["api"]["ai"]["translationBatch"]>[0],
          options?: Parameters<FollowClient["api"]["ai"]["translationBatch"]>[1],
        ) => {
          if (isLocalByokActive()) {
            const response = await createLocalTranslationBatchResponse(params)
            return response as unknown as Awaited<
              ReturnType<FollowClient["api"]["ai"]["translationBatch"]>
            >
          }
          return target.translationBatch(params, options)
        }
      }

      if (prop === "summaryTitle") {
        return async (
          params: Parameters<FollowClient["api"]["ai"]["summaryTitle"]>[0],
          options?: Parameters<FollowClient["api"]["ai"]["summaryTitle"]>[1],
        ) => {
          if (isLocalByokActive()) {
            const result = await generateLocalChatTitle(params)
            return result as Awaited<ReturnType<FollowClient["api"]["ai"]["summaryTitle"]>>
          }
          return target.summaryTitle(params, options)
        }
      }

      return Reflect.get(target, prop, receiver)
    },
  })

  return new Proxy(api, {
    get(target, prop, receiver) {
      if (prop === "ai") {
        return wrappedAI
      }
      return Reflect.get(target, prop, receiver)
    },
  })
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
