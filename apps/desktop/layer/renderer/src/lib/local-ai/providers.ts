import type { ByokProviderName, UserByokProviderConfig } from "@follow/shared/settings/interface"
import type { ConfigResponse } from "@follow-app/client-sdk"

import { getAISettings, useAISettingSelector } from "~/atoms/settings/ai"

export type LocalAICliProtocol = "codex-cli" | "agy-cli" | "claude-cli"
export type LocalAIProtocol = "openai" | "google" | "anthropic" | LocalAICliProtocol

export const isCliByokProvider = (provider: ByokProviderName): provider is LocalAICliProtocol => {
  return provider === "codex-cli" || provider === "agy-cli" || provider === "claude-cli"
}

export interface ByokProviderPreset {
  value: ByokProviderName
  label: string
  defaultBaseURL: string
  defaultModel: string
  modelPlaceholder: string
  protocol: LocalAIProtocol
  allowMultiple?: boolean
  isCli?: boolean
}

export const BYOK_PROVIDER_PRESETS: readonly ByokProviderPreset[] = [
  {
    value: "codex-cli",
    label: "Codex CLI (Local)",
    defaultBaseURL: "codex",
    defaultModel: "default",
    modelPlaceholder: "default (or e.g. o3, gpt-5)",
    protocol: "codex-cli",
    isCli: true,
  },
  {
    value: "agy-cli",
    label: "Antigravity CLI / agy (Local)",
    defaultBaseURL: "agy",
    defaultModel: "default",
    modelPlaceholder: "default",
    protocol: "agy-cli",
    isCli: true,
  },
  {
    value: "claude-cli",
    label: "Claude Code CLI (Local)",
    defaultBaseURL: "claude",
    defaultModel: "default",
    modelPlaceholder: "default (or e.g. sonnet, haiku)",
    protocol: "claude-cli",
    isCli: true,
  },
  {
    value: "openai",
    label: "OpenAI",
    defaultBaseURL: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    modelPlaceholder: "gpt-4o-mini, gpt-4o",
    protocol: "openai",
  },
  {
    value: "deepseek",
    label: "DeepSeek",
    defaultBaseURL: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    modelPlaceholder: "deepseek-chat, deepseek-reasoner",
    protocol: "openai",
  },
  {
    value: "google",
    label: "Google Gemini",
    defaultBaseURL: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-flash",
    modelPlaceholder: "gemini-2.5-flash, gemini-2.5-pro",
    protocol: "google",
  },
  {
    value: "anthropic",
    label: "Anthropic Claude",
    defaultBaseURL: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-4-5",
    modelPlaceholder: "claude-sonnet-4-5, claude-3-5-haiku-latest",
    protocol: "anthropic",
  },
  {
    value: "openrouter",
    label: "OpenRouter",
    defaultBaseURL: "https://openrouter.ai/api/v1",
    defaultModel: "openai/gpt-4o-mini",
    modelPlaceholder: "openai/gpt-4o-mini, anthropic/claude-sonnet-4",
    protocol: "openai",
  },
  {
    value: "openai-compatible",
    label: "OpenAI Compatible (SiliconFlow / Ollama / Custom)",
    defaultBaseURL: "https://api.siliconflow.cn/v1",
    defaultModel: "Qwen/Qwen2.5-7B-Instruct",
    modelPlaceholder: "Qwen/Qwen2.5-7B-Instruct, llama3.2",
    protocol: "openai",
    allowMultiple: true,
  },
  {
    value: "vercel-ai-gateway",
    label: "Vercel AI Gateway",
    defaultBaseURL: "https://ai-gateway.vercel.sh/v1",
    defaultModel: "openai/gpt-4o-mini",
    modelPlaceholder: "openai/gpt-4o-mini",
    protocol: "openai",
  },
] as const

export const getByokProviderPreset = (provider: ByokProviderName): ByokProviderPreset => {
  return BYOK_PROVIDER_PRESETS.find((item) => item.value === provider) ?? BYOK_PROVIDER_PRESETS[0]!
}

export const isLocalhostBaseURL = (baseURL?: string | null): boolean => {
  if (!baseURL) return false
  try {
    const parsed = new URL(baseURL)
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "0.0.0.0" ||
      parsed.hostname.endsWith(".local")
    )
  } catch {
    return false
  }
}

export const isByokProviderUsable = (config: UserByokProviderConfig): boolean => {
  if (isCliByokProvider(config.provider)) return true
  const hasKey = Boolean(config.apiKey?.trim())
  if (hasKey) return true
  return config.provider === "openai-compatible" && isLocalhostBaseURL(config.baseURL)
}

export interface ResolvedLocalModel {
  /** Model identifier passed in AIModelIndicator, e.g. `openai/gpt-4o-mini` */
  id: string
  label: string
  modelName: string
  providerName: ByokProviderName
  providerLabel: string
  protocol: LocalAIProtocol
  baseURL: string
  apiKey: string
  headers: Record<string, string>
}

const mapProviderIconPrefix = (provider: ByokProviderName): string => {
  switch (provider) {
    case "codex-cli":
    case "openai":
    case "openai-compatible":
    case "openrouter":
    case "vercel-ai-gateway": {
      return "openai"
    }
    case "agy-cli":
    case "google": {
      return "google"
    }
    case "claude-cli":
    case "anthropic": {
      return "anthropic"
    }
    case "deepseek": {
      return "deepseek"
    }
  }
}

export const parseProviderModelList = (config: UserByokProviderConfig): string[] => {
  const preset = getByokProviderPreset(config.provider)
  const raw = config.modelName?.trim()
  if (!raw) {
    return [preset.defaultModel]
  }
  const list = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
  return list.length > 0 ? list : [preset.defaultModel]
}

export const buildResolvedModelsForProvider = (
  config: UserByokProviderConfig,
  providerIndex = 0,
): ResolvedLocalModel[] => {
  if (!isByokProviderUsable(config)) return []

  const preset = getByokProviderPreset(config.provider)
  const isCli = isCliByokProvider(config.provider)
  const baseURL = isCli
    ? config.baseURL?.trim() || ""
    : (config.baseURL?.trim() || preset.defaultBaseURL).replace(/\/+$/, "")
  const apiKey = config.apiKey?.trim() || "local"
  const customLabel = config.name?.trim() || preset.label
  const iconPrefix = mapProviderIconPrefix(config.provider)
  const models = parseProviderModelList(config)

  // If Google Gemini is pointed at an OpenAI-compatible /v1 endpoint, speak OpenAI protocol
  const protocol: LocalAIProtocol =
    config.provider === "google" && /\/v1(?:\/chat\/completions)?$/i.test(baseURL)
      ? "openai"
      : preset.protocol

  return models.map((modelName) => {
    const suffix = providerIndex > 0 ? `#${providerIndex + 1}` : ""
    const modelIdSegment = isCli
      ? modelName === "default"
        ? config.provider
        : `${config.provider}:${modelName}`
      : modelName
    const label = isCli && modelName === "default" ? customLabel : `${modelName} (${customLabel})`
    return {
      id: `${iconPrefix}/${modelIdSegment}${suffix}`,
      label,
      modelName,
      providerName: config.provider,
      providerLabel: customLabel,
      protocol,
      baseURL,
      apiKey,
      headers: config.headers ?? {},
    }
  })
}

export const getConfiguredLocalModels = (): ResolvedLocalModel[] => {
  const byok = getAISettings().byok
  if (!byok?.enabled || !Array.isArray(byok.providers)) {
    return []
  }

  const seenIds = new Set<string>()
  const resolved: ResolvedLocalModel[] = []

  byok.providers.forEach((provider, idx) => {
    for (const model of buildResolvedModelsForProvider(provider, idx)) {
      let candidateId = model.id
      if (seenIds.has(candidateId)) {
        candidateId = `${model.id}-${idx}`
      }
      seenIds.add(candidateId)
      resolved.push({ ...model, id: candidateId })
    }
  })

  return resolved
}

export const isLocalByokActive = (): boolean => {
  return getConfiguredLocalModels().length > 0
}

export const useIsLocalByokActive = (): boolean => {
  return useAISettingSelector((aiSettings) => {
    const byok = aiSettings.byok
    if (!byok?.enabled || !Array.isArray(byok.providers)) return false
    return byok.providers.some((provider) => isByokProviderUsable(provider))
  })
}

export const resolveLocalModel = (selectedModel?: string | null): ResolvedLocalModel | null => {
  const models = getConfiguredLocalModels()
  if (models.length === 0) return null

  if (selectedModel) {
    const exact = models.find((m) => m.id === selectedModel || m.modelName === selectedModel)
    if (exact) return exact
  }

  return models[0]!
}

/**
 * Merges configured local BYOK models into the AI configuration response so the chat model
 * selector lists them without plan restrictions and works even when official server AI is unavailable.
 */
export const mergeLocalModelsIntoConfig = (
  serverConfig?: ConfigResponse | null,
): ConfigResponse => {
  const localModels = getConfiguredLocalModels()
  const baseConfig: ConfigResponse = serverConfig ?? {
    defaultModel: localModels[0]?.id ?? "auto",
    availableModels: [],
    availableModelsMenu: [],
    rateLimit: {
      maxTokens: Number.MAX_SAFE_INTEGER,
      currentTokens: 0,
      remainingTokens: Number.MAX_SAFE_INTEGER,
      windowDuration: 86_400_000,
      windowResetTime: Date.now() + 86_400_000,
    },
    attachmentLimits: {
      maxFiles: 10,
      remainingFiles: 10,
      windowDuration: 86_400_000,
      windowResetTime: Date.now() + 86_400_000,
    },
    usage: {
      total: Number.MAX_SAFE_INTEGER,
      used: 0,
      remaining: Number.MAX_SAFE_INTEGER,
      resetAt: new Date(Date.now() + 86_400_000),
    },
    freeQuota: {
      shouldCheckDailyLimit: false,
      remainingRequests: Number.MAX_SAFE_INTEGER,
      remainingMonthlyRequests: Number.MAX_SAFE_INTEGER,
      role: "free",
      dailyLimit: Number.MAX_SAFE_INTEGER,
      monthlyLimit: Number.MAX_SAFE_INTEGER,
    },
  }

  if (localModels.length === 0) {
    return baseConfig
  }

  const localIds = localModels.map((m) => m.id)
  const localMenuItems = [
    { label: "Local BYOK" },
    ...localModels.map((m) => ({
      label: m.label,
      value: m.id,
    })),
  ]

  const existingIds = (baseConfig.availableModels ?? []).filter((id) => !localIds.includes(id))
  const existingMenu = baseConfig.availableModelsMenu ?? []

  return {
    ...baseConfig,
    defaultModel: localModels[0]!.id,
    availableModels: [...localIds, ...existingIds],
    availableModelsMenu: [...localMenuItems, ...existingMenu],
  }
}
