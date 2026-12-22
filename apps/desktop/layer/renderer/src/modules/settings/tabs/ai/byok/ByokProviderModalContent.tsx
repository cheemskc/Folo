import { Button } from "@follow/components/ui/button/index.js"
import { Input } from "@follow/components/ui/input/index.js"
import { Label } from "@follow/components/ui/label/index.jsx"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@follow/components/ui/select/index.js"
import type { ByokProviderName, UserByokProviderConfig } from "@follow/shared/settings/interface"
import { cn } from "@follow/utils/utils"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"

import { ipcServices } from "~/lib/client"
import type { DiscoveredLocalModel, LocalAICliProtocol } from "~/lib/local-ai"
import {
  fetchProviderModels,
  getByokProviderPreset,
  isByokProviderUsable,
  isCliByokProvider,
  testProviderConnection,
} from "~/lib/local-ai"

import { PROVIDER_OPTIONS } from "./constants"

interface DetectedCliInfo {
  command: string
  installed: boolean
  executablePath: string | null
}

interface ByokProviderModalContentProps {
  provider: UserByokProviderConfig | null
  initialProviderName?: ByokProviderName
  configuredProviders?: ByokProviderName[]
  onSave: (provider: UserByokProviderConfig) => void
  onCancel: () => void
}

const EMPTY_CONFIGURED_PROVIDERS: ByokProviderName[] = []

const parseSelectedModelNames = (raw?: string | null): string[] => {
  if (!raw?.trim()) return []
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
}

export const ByokProviderModalContent = ({
  provider,
  initialProviderName,
  configuredProviders = EMPTY_CONFIGURED_PROVIDERS,
  onSave,
  onCancel,
}: ByokProviderModalContentProps) => {
  const { t } = useTranslation("ai")

  const availableProviders = PROVIDER_OPTIONS.filter(
    (option) =>
      option.allowMultiple ||
      !configuredProviders.includes(option.value) ||
      option.value === provider?.provider,
  )

  const defaultProvider =
    provider?.provider ?? initialProviderName ?? availableProviders[0]?.value ?? "codex-cli"

  const [formData, setFormData] = useState<UserByokProviderConfig>({
    provider: defaultProvider,
    name: provider?.name ?? null,
    baseURL: provider?.baseURL ?? null,
    apiKey: provider?.apiKey ?? null,
    modelName: provider?.modelName ?? null,
    headers: provider?.headers ?? {},
  })
  const [isApiKeyMissing, setIsApiKeyMissing] = useState(false)
  const [isTesting, setIsTesting] = useState(false)
  const [detectedClis, setDetectedClis] = useState<
    Partial<Record<LocalAICliProtocol, DetectedCliInfo>>
  >({})
  const [discoveredModels, setDiscoveredModels] = useState<DiscoveredLocalModel[]>([])
  const [isLoadingModels, setIsLoadingModels] = useState(false)
  const [modelsFetchedOnce, setModelsFetchedOnce] = useState(false)
  const baseURLRef = useRef(formData.baseURL)
  baseURLRef.current = formData.baseURL

  useEffect(() => {
    let active = true
    const detect = ipcServices?.ai?.detectLocalClis
    if (!detect) return
    void detect()
      .then((result) => {
        if (active && result) {
          setDetectedClis(result)
        }
      })
      .catch(() => {
        // Ignore detection failures outside Electron
      })
    return () => {
      active = false
    }
  }, [])

  const activePreset = getByokProviderPreset(formData.provider)
  const isCli = isCliByokProvider(formData.provider)
  const activeCliInfo = isCli ? detectedClis[formData.provider] : undefined
  const selectedModels = useMemo(
    () => parseSelectedModelNames(formData.modelName),
    [formData.modelName],
  )

  const handleLoadModels = useCallback(
    async (config: UserByokProviderConfig, silent = false) => {
      setIsLoadingModels(true)
      try {
        const models = await fetchProviderModels(config)
        setDiscoveredModels(models)
        setModelsFetchedOnce(true)
        if (!silent && models.length === 0) {
          toast.info(t("byok.providers.form.detect_models_empty"))
        }
      } catch (error) {
        setDiscoveredModels([])
        setModelsFetchedOnce(true)
        if (!silent) {
          const message = error instanceof Error ? error.message : String(error)
          toast.error(t("byok.providers.form.test_failed", { error: message }))
        }
      } finally {
        setIsLoadingModels(false)
      }
    },
    [t],
  )

  // Automatically discover models whenever a local CLI provider is selected
  useEffect(() => {
    setDiscoveredModels([])
    setModelsFetchedOnce(false)
    if (!isCliByokProvider(formData.provider)) return

    let active = true
    setIsLoadingModels(true)
    void fetchProviderModels({
      provider: formData.provider,
      baseURL: baseURLRef.current,
    })
      .then((models) => {
        if (!active) return
        setDiscoveredModels(models)
        setModelsFetchedOnce(true)
        // Auto-select the default (or first) discovered model when adding a fresh CLI provider
        if (!provider && models.length > 0) {
          setFormData((prev) => {
            if (prev.modelName?.trim()) return prev
            const defaultModel = models.find((m) => m.isDefault) ?? models[0]!
            return {
              ...prev,
              modelName: defaultModel.id,
            }
          })
        }
      })
      .catch(() => {
        if (!active) return
        setDiscoveredModels([])
        setModelsFetchedOnce(true)
      })
      .finally(() => {
        if (active) setIsLoadingModels(false)
      })

    return () => {
      active = false
    }
  }, [formData.provider, provider])

  const handleToggleModel = (modelId: string) => {
    const current = parseSelectedModelNames(formData.modelName)
    const exists = current.includes(modelId)
    const next = exists ? current.filter((item) => item !== modelId) : [...current, modelId]
    setFormData((prev) => ({
      ...prev,
      modelName: next.length > 0 ? next.join(", ") : null,
    }))
  }

  const handleSelectAllModels = () => {
    if (discoveredModels.length === 0) return
    setFormData((prev) => ({
      ...prev,
      modelName: discoveredModels.map((m) => m.id).join(", "),
    }))
  }

  const handleClearModels = () => {
    setFormData((prev) => ({
      ...prev,
      modelName: null,
    }))
  }

  const buildCleanedConfig = (): UserByokProviderConfig | null => {
    if (!formData.provider) return null
    const cleaned: UserByokProviderConfig = {
      ...formData,
      name: formData.name?.trim() || null,
      baseURL: formData.baseURL?.trim() || null,
      apiKey: isCli ? null : formData.apiKey?.trim() || null,
      modelName: formData.modelName?.trim() || null,
    }
    if (!isByokProviderUsable(cleaned)) {
      setIsApiKeyMissing(true)
      return null
    }
    return cleaned
  }

  const handleTestConnection = async () => {
    const cleaned = buildCleanedConfig()
    if (!cleaned) return

    setIsTesting(true)
    try {
      const result = await testProviderConnection(cleaned)
      toast.success(
        t("byok.providers.form.test_success", {
          model: result.model,
          latency: result.latencyMs,
        }),
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      toast.error(t("byok.providers.form.test_failed", { error: message }))
    } finally {
      setIsTesting(false)
    }
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const cleaned = buildCleanedConfig()
    if (!cleaned) return
    onSave(cleaned)
  }

  const canFetchModels = isCli || isByokProviderUsable(formData)

  return (
    <form onSubmit={handleSubmit} className="min-w-[46ch] max-w-lg space-y-4">
      <div className="space-y-2">
        <Label htmlFor="provider">{t("byok.providers.form.provider")}</Label>
        <Select
          value={formData.provider}
          disabled={availableProviders.length === 0}
          onValueChange={(value) => {
            setIsApiKeyMissing(false)
            setFormData({
              ...formData,
              provider: value as ByokProviderName,
              modelName: null,
            })
          }}
        >
          <SelectTrigger id="provider">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {availableProviders.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {isCli && activeCliInfo && (
        <div
          className={
            activeCliInfo.installed
              ? "rounded-md border border-accent/25 bg-accent/5 px-3 py-2 text-xs text-text-secondary"
              : "rounded-md border border-orange/30 bg-orange/5 px-3 py-2 text-xs text-orange"
          }
        >
          {activeCliInfo.installed
            ? t("byok.providers.form.cli_detected", {
                path: activeCliInfo.executablePath ?? activeCliInfo.command,
              })
            : t("byok.providers.form.cli_not_detected", {
                command: activeCliInfo.command,
              })}
        </div>
      )}

      <div className="space-y-2">
        <Label htmlFor="displayName">{t("byok.providers.form.display_name")}</Label>
        <Input
          id="displayName"
          type="text"
          placeholder={t("byok.providers.form.display_name_placeholder", {
            provider: activePreset.label,
          })}
          value={formData.name ?? ""}
          onChange={(e) =>
            setFormData({
              ...formData,
              name: e.target.value || null,
            })
          }
        />
      </div>

      <div className="space-y-2">
        <Label htmlFor="baseURL">
          {isCli ? t("byok.providers.form.cli_path") : t("byok.providers.form.base_url")}
        </Label>
        <Input
          id="baseURL"
          type={isCli ? "text" : "url"}
          placeholder={
            isCli
              ? activeCliInfo?.executablePath || activePreset.defaultBaseURL
              : activePreset.defaultBaseURL
          }
          value={formData.baseURL ?? ""}
          onChange={(e) => {
            setIsApiKeyMissing(false)
            setFormData({
              ...formData,
              baseURL: e.target.value || null,
            })
          }}
        />
        <p className="text-xs text-text-secondary">
          {isCli ? t("byok.providers.form.cli_path_help") : t("byok.providers.form.base_url_help")}
        </p>
      </div>

      {!isCli && (
        <div className="space-y-2">
          <Label htmlFor="apiKey">{t("byok.providers.form.api_key")}</Label>
          <Input
            id="apiKey"
            type="password"
            aria-invalid={isApiKeyMissing}
            placeholder={t("byok.providers.form.api_key_placeholder")}
            value={formData.apiKey ?? ""}
            onChange={(e) => {
              setIsApiKeyMissing(false)
              setFormData({
                ...formData,
                apiKey: e.target.value || null,
              })
            }}
          />
          {isApiKeyMissing && (
            <p className="text-xs text-red">{t("byok.providers.form.api_key_required")}</p>
          )}
          <p className="text-xs text-text-secondary">{t("byok.providers.form.api_key_help")}</p>
        </div>
      )}

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="modelName">{t("byok.providers.form.model_name")}</Label>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            buttonClassName="h-6 px-2 text-xs text-text-secondary hover:text-text"
            disabled={!canFetchModels}
            isLoading={isLoadingModels}
            onClick={() => void handleLoadModels(formData, false)}
          >
            <i className="i-mgc-refresh-2-cute-re mr-1 size-3.5" />
            {t("byok.providers.form.detect_models")}
          </Button>
        </div>

        <Input
          id="modelName"
          type="text"
          placeholder={activePreset.modelPlaceholder}
          value={formData.modelName ?? ""}
          onChange={(e) =>
            setFormData({
              ...formData,
              modelName: e.target.value || null,
            })
          }
        />

        {isLoadingModels && discoveredModels.length === 0 && (
          <div className="rounded-md border border-border/70 bg-fill-tertiary/40 px-3 py-2 text-xs text-text-secondary">
            {t("byok.providers.form.detecting_models")}
          </div>
        )}

        {discoveredModels.length > 0 && (
          <div className="space-y-2 rounded-lg border border-border/70 bg-fill-tertiary/40 p-2.5">
            <div className="flex items-center justify-between text-[11px] text-text-secondary">
              <span>
                {t("byok.providers.form.detected_models_count", { count: discoveredModels.length })}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="text-accent hover:underline"
                  onClick={handleSelectAllModels}
                >
                  {t("byok.providers.form.select_all_models")}
                </button>
                {selectedModels.length > 0 && (
                  <button
                    type="button"
                    className="text-text-tertiary hover:text-text"
                    onClick={handleClearModels}
                  >
                    {t("byok.providers.form.clear_models")}
                  </button>
                )}
              </div>
            </div>

            <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto pr-1">
              {discoveredModels.map((item) => {
                const selectedIdx = selectedModels.indexOf(item.id)
                const isSelected = selectedIdx !== -1
                const isPrimary = selectedIdx === 0
                return (
                  <button
                    key={item.id}
                    type="button"
                    title={item.id}
                    onClick={() => handleToggleModel(item.id)}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-left text-xs transition-colors",
                      isSelected
                        ? "border-accent bg-accent/15 text-accent"
                        : "border-border/70 bg-background text-text-secondary hover:border-border hover:text-text",
                    )}
                  >
                    {isSelected && <i className="i-mgc-check-cute-re size-3 shrink-0" />}
                    <span className="truncate">{item.label}</span>
                    {isPrimary && (
                      <span className="ml-0.5 rounded bg-accent/20 px-1 text-[10px] font-medium text-accent">
                        {t("byok.providers.form.default_model_badge")}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {!isLoadingModels && modelsFetchedOnce && discoveredModels.length === 0 && isCli && (
          <p className="text-xs text-text-tertiary">
            {t("byok.providers.form.detect_models_empty")}
          </p>
        )}

        <p className="text-xs text-text-secondary">
          {isCli
            ? t("byok.providers.form.cli_model_help")
            : t("byok.providers.form.model_name_help")}
        </p>
      </div>

      <div className="flex items-center justify-between gap-2 pt-1">
        <Button
          type="button"
          variant="outline"
          isLoading={isTesting}
          onClick={handleTestConnection}
        >
          <i className="i-mgc-flash-cute-re mr-1.5 size-4" />
          {t("byok.providers.form.test_connection")}
        </Button>

        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" onClick={onCancel}>
            {t("words.cancel", { ns: "common" })}
          </Button>
          <Button type="submit">{t("words.save", { ns: "common" })}</Button>
        </div>
      </div>
    </form>
  )
}
