import { Button } from "@follow/components/ui/button/index.js"
import { Tooltip, TooltipContent, TooltipTrigger } from "@follow/components/ui/tooltip/index.jsx"
import type { UserByokProviderConfig } from "@follow/shared/settings/interface"
import { useTranslation } from "react-i18next"

import {
  getByokProviderPreset,
  isByokProviderUsable,
  isCliByokProvider,
  parseProviderModelList,
} from "~/lib/local-ai"

interface ByokProviderItemProps {
  provider: UserByokProviderConfig
  onDelete: () => void
  onEdit?: () => void
}

export const ByokProviderItem = ({ provider, onEdit, onDelete }: ByokProviderItemProps) => {
  const { t } = useTranslation("ai")

  const preset = getByokProviderPreset(provider.provider)
  const isCli = isCliByokProvider(provider.provider)
  const providerLabel = provider.name?.trim() || preset.label
  const usable = isByokProviderUsable(provider)
  const models = parseProviderModelList(provider)
  const displayBaseURL = provider.baseURL?.trim() || preset.defaultBaseURL

  return (
    <div className="group -ml-3 rounded-lg border border-border p-3 transition-colors hover:bg-material-medium">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-sm font-medium text-text">{providerLabel}</h4>
            {isCli && (
              <span className="inline-flex items-center gap-1 rounded bg-fill-secondary px-1.5 py-0.5 text-[11px] text-text-secondary">
                <i className="i-mgc-ai-cute-re size-3" />
                {t("byok.providers.local_cli")}
              </span>
            )}
            {provider.name?.trim() && (
              <span className="rounded bg-fill-secondary px-1.5 py-0.5 text-[11px] text-text-secondary">
                {preset.label}
              </span>
            )}
            {usable ? (
              <span className="inline-flex rounded-full bg-accent/10 px-2 py-0.5 text-xs text-accent">
                {t("byok.providers.configured")}
              </span>
            ) : (
              <span className="inline-flex rounded-full bg-orange/10 px-2 py-0.5 text-xs text-orange">
                {t("byok.providers.missing_api_key")}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {models.slice(0, 6).map((m) => (
              <span
                key={m}
                className="inline-flex items-center rounded-md border border-border/70 bg-fill-tertiary px-2 py-0.5 font-mono text-[11px] text-text-secondary"
              >
                {m}
              </span>
            ))}
            {models.length > 6 && (
              <span className="inline-flex items-center rounded-md border border-border/70 bg-fill-tertiary px-2 py-0.5 text-[11px] text-text-tertiary">
                +{models.length - 6}
              </span>
            )}
          </div>

          <p className="truncate text-[11px] text-text-tertiary">{displayBaseURL}</p>
        </div>

        <div className="flex shrink-0 items-center gap-1 opacity-60 transition-opacity group-hover:opacity-100">
          {onEdit && (
            <Tooltip delayDuration={300}>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={t("byok.providers.edit")}
                  onClick={onEdit}
                >
                  <i className="i-mgc-edit-cute-re size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t("byok.providers.edit")}</TooltipContent>
            </Tooltip>
          )}
          <Tooltip delayDuration={300}>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                aria-label={t("byok.providers.delete")}
                onClick={onDelete}
              >
                <i className="i-mgc-delete-2-cute-re size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t("byok.providers.delete")}</TooltipContent>
          </Tooltip>
        </div>
      </div>
    </div>
  )
}
