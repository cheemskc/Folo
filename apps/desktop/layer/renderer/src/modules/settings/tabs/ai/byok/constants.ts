import type { ByokProviderName } from "@follow/shared/settings/interface"

import { BYOK_PROVIDER_PRESETS } from "~/lib/local-ai"

export const PROVIDER_OPTIONS: {
  value: ByokProviderName
  label: string
  allowMultiple?: boolean
}[] = BYOK_PROVIDER_PRESETS.map((preset) => ({
  value: preset.value,
  label: preset.label,
  allowMultiple: preset.allowMultiple,
}))
