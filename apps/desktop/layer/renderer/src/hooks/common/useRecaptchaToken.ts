import { env } from "@follow/shared/env.desktop"
import { useCallback } from "react"
import { useGoogleReCaptcha } from "react-google-recaptcha-v3"

type FoloE2EWindow = Window &
  typeof globalThis & {
    __FOLO_E2E_RECAPTCHA_TOKEN__?: string
  }

const isLocalApiEndpoint = () => {
  try {
    const parsed = new URL(env.VITE_API_URL)
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1"
  } catch {
    return false
  }
}

export const useRecaptchaToken = () => {
  const { executeRecaptcha } = useGoogleReCaptcha()

  return useCallback(
    async (action: string) => {
      const e2eToken = (window as FoloE2EWindow).__FOLO_E2E_RECAPTCHA_TOKEN__
      if (e2eToken) {
        return e2eToken
      }

      // Only send synthetic e2e-token during automated WebDriver runs or against a local mock API;
      // sending "r3:e2e-token" to production api.folo.is from localhost:5173 dev server gets rejected.
      if (navigator.webdriver || isLocalApiEndpoint()) {
        return "e2e-token"
      }

      if (!executeRecaptcha) {
        return null
      }

      try {
        return await executeRecaptcha(action)
      } catch (error) {
        console.error("Failed to execute reCAPTCHA", error)
        return null
      }
    },
    [executeRecaptcha],
  )
}
