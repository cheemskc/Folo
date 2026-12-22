import { Button } from "@follow/components/ui/button/index.js"
import { Label } from "@follow/components/ui/label/index.jsx"
import { Switch } from "@follow/components/ui/switch/index.jsx"
import type { UserByokProviderConfig } from "@follow/shared/settings/interface"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"

import { getAISettings, setAISetting, useAISettingKey } from "~/atoms/settings/ai"
import { useDialog, useModalStack } from "~/components/ui/modal/stacked/hooks"
import { ipcServices } from "~/lib/client"
import type { LocalAICliProtocol } from "~/lib/local-ai"
import { getByokProviderPreset } from "~/lib/local-ai"

import { ByokProviderItem } from "./ByokProviderItem"
import { ByokProviderModalContent } from "./ByokProviderModalContent"
import { PROVIDER_OPTIONS } from "./constants"

interface DetectedCliItem {
  cli: LocalAICliProtocol
  command: string
  installed: boolean
  executablePath: string | null
}

export const ByokSection = () => {
  const { t } = useTranslation("ai")
  const byokSetting = useAISettingKey("byok")
  const byok = byokSetting ?? { enabled: false, providers: [] }
  const { present } = useModalStack()
  const { ask } = useDialog()
  const queryClient = useQueryClient()
  const enabledSwitchId = useId()
  const [detectedClis, setDetectedClis] = useState<DetectedCliItem[]>([])

  useEffect(() => {
    let active = true
    const detect = ipcServices?.ai?.detectLocalClis
    if (!detect) return
    void detect()
      .then((result) => {
        if (!active || !result) return
        setDetectedClis(Object.values(result).filter((item) => item.installed))
      })
      .catch(() => {
        // Ignore outside Electron
      })
    return () => {
      active = false
    }
  }, [])

  const quickAddClis = detectedClis.filter(
    (item) => !byok.providers.some((p) => p.provider === item.cli),
  )

  const handleQuickAddCli = (item: DetectedCliItem) => {
    const currentByok = getAISettings().byok ?? { enabled: false, providers: [] }
    if (currentByok.providers.some((p) => p.provider === item.cli)) return
    const configuredProviders = currentByok.providers.map((p) => p.provider)

    present({
      title: t("byok.providers.add_title"),
      content: ({ dismiss }: { dismiss: () => void }) => (
        <ByokProviderModalContent
          provider={null}
          initialProviderName={item.cli}
          configuredProviders={configuredProviders}
          onSave={(provider) => {
            const updatedByok = getAISettings().byok ?? { enabled: false, providers: [] }
            setAISetting("byok", {
              ...updatedByok,
              enabled: true,
              providers: [
                ...updatedByok.providers,
                {
                  ...provider,
                  baseURL: provider.baseURL || item.executablePath,
                },
              ],
            })
            refreshAIConfig()
            toast.success(t("byok.providers.added"))
            dismiss()
          }}
          onCancel={dismiss}
        />
      ),
    })
  }

  const refreshAIConfig = () => {
    void queryClient.invalidateQueries({ queryKey: ["aiConfiguration"] })
    void queryClient.invalidateQueries({ queryKey: ["summary"] })
    void queryClient.invalidateQueries({ queryKey: ["translation"] })
  }

  const handleToggleEnabled = (enabled: boolean) => {
    setAISetting("byok", {
      ...byok,
      enabled,
    })
    refreshAIConfig()
  }

  const canAddMoreProviders = PROVIDER_OPTIONS.some(
    (opt) => opt.allowMultiple || !byok.providers.some((p) => p.provider === opt.value),
  )

  const handleAddProvider = () => {
    const currentByok = getAISettings().byok ?? { enabled: false, providers: [] }
    const configuredProviders = currentByok.providers.map((p) => p.provider)

    present({
      title: t("byok.providers.add_title"),
      content: ({ dismiss }: { dismiss: () => void }) => (
        <ByokProviderModalContent
          provider={null}
          configuredProviders={configuredProviders}
          onSave={(provider) => {
            const updatedByok = getAISettings().byok ?? { enabled: false, providers: [] }
            setAISetting("byok", {
              ...updatedByok,
              enabled: true,
              providers: [...updatedByok.providers, provider],
            })
            refreshAIConfig()
            toast.success(t("byok.providers.added"))
            dismiss()
          }}
          onCancel={dismiss}
        />
      ),
    })
  }

  const handleEditProvider = (index: number, provider: UserByokProviderConfig) => {
    const currentByok = getAISettings().byok ?? { enabled: false, providers: [] }
    const configuredProviders = currentByok.providers
      .filter((_, i) => i !== index)
      .map((p) => p.provider)

    present({
      title: t("byok.providers.edit_title"),
      content: ({ dismiss }: { dismiss: () => void }) => (
        <ByokProviderModalContent
          provider={provider}
          configuredProviders={configuredProviders}
          onSave={(updatedProvider) => {
            const updatedByok = getAISettings().byok ?? { enabled: false, providers: [] }
            const updatedProviders = [...updatedByok.providers]
            updatedProviders[index] = updatedProvider
            setAISetting("byok", {
              ...updatedByok,
              providers: updatedProviders,
            })
            refreshAIConfig()
            toast.success(t("byok.providers.updated"))
            dismiss()
          }}
          onCancel={dismiss}
        />
      ),
    })
  }

  const handleDeleteProvider = async (index: number) => {
    const confirmed = await ask({
      title: t("byok.providers.delete_title"),
      message: t("byok.providers.delete_message"),
      confirmText: t("words.delete", { ns: "common" }),
      cancelText: t("words.cancel", { ns: "common" }),
      variant: "danger",
    })

    if (confirmed) {
      const currentByok = getAISettings().byok ?? { enabled: false, providers: [] }
      const updatedProviders = currentByok.providers.filter((_, i) => i !== index)
      setAISetting("byok", {
        ...currentByok,
        providers: updatedProviders,
      })
      refreshAIConfig()
      toast.success(t("byok.providers.deleted"))
    }
  }

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <div className="space-y-1">
            <Label htmlFor={enabledSwitchId} className="text-sm font-medium text-text">
              {t("byok.enabled")}
            </Label>
            <div className="text-xs text-text-secondary">{t("byok.description")}</div>
          </div>
          <Switch
            id={enabledSwitchId}
            checked={byok.enabled}
            onCheckedChange={handleToggleEnabled}
          />
        </div>
      </div>

      {(byok.enabled || byok.providers.length > 0) && (
        <>
          <div className="flex items-center justify-between">
            <Label className="text-sm font-medium text-text">{t("byok.providers.title")}</Label>
            {canAddMoreProviders && (
              <Button variant="outline" size="sm" onClick={handleAddProvider}>
                <i className="i-mgc-add-cute-re mr-2 size-4" />
                {t("byok.providers.add")}
              </Button>
            )}
          </div>

          {quickAddClis.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-fill-tertiary/50 px-3 py-2">
              <span className="text-xs text-text-secondary">
                {t("byok.providers.quick_add_cli")}
              </span>
              {quickAddClis.map((item) => {
                const preset = getByokProviderPreset(item.cli)
                return (
                  <Button
                    key={item.cli}
                    variant="outline"
                    size="sm"
                    onClick={() => handleQuickAddCli(item)}
                  >
                    <i className="i-mgc-ai-cute-re mr-1.5 size-3.5" />
                    {preset.label}
                  </Button>
                )
              })}
            </div>
          )}

          {byok.providers.length === 0 && (
            <div className="py-8 text-center">
              <div className="mx-auto mb-3 flex size-12 items-center justify-center rounded-full bg-fill-secondary">
                <i className="i-mgc-key-2-cute-re size-6 text-text" />
              </div>
              <h4 className="mb-1 text-sm font-medium text-text">
                {t("byok.providers.empty.title")}
              </h4>
              <p className="text-xs text-text-secondary">{t("byok.providers.empty.description")}</p>
            </div>
          )}

          <div className="!mt-2 space-y-3">
            {byok.providers.map((provider, index) => (
              <ByokProviderItem
                key={`${provider.provider}-${index}`}
                provider={provider}
                onDelete={() => handleDeleteProvider(index)}
                onEdit={() => handleEditProvider(index, provider)}
              />
            ))}
          </div>
        </>
      )}
    </div>
  )
}
