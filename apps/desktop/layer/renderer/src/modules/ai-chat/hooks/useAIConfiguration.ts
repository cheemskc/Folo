import { useQuery } from "@tanstack/react-query"
import { useMemo } from "react"

import { useAISettingKey } from "~/atoms/settings/ai"
import { followApi } from "~/lib/api-client"
import { mergeLocalModelsIntoConfig } from "~/lib/local-ai"

export const useAIConfiguration = () => {
  const byok = useAISettingKey("byok")

  const query = useQuery({
    queryKey: ["aiConfiguration"],
    queryFn: async () => {
      return followApi.ai.config()
    },
    staleTime: 5 * 60 * 1000,
    retry: false,
  })

  const mergedData = useMemo(() => {
    if (!query.data && !byok?.enabled) {
      return query.data
    }
    return mergeLocalModelsIntoConfig(query.data ?? null)
  }, [byok, query.data])

  return {
    ...query,
    data: mergedData,
  }
}
