import { Button } from "@follow/components/ui/button/index.js"
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormMessage,
} from "@follow/components/ui/form/index.jsx"
import { Input } from "@follow/components/ui/input/index.js"
import { IN_ELECTRON } from "@follow/shared/constants"
import { userActions } from "@follow/store/user/store"
import type { AuthUser } from "@follow-app/client-sdk"
import { zodResolver } from "@hookform/resolvers/zod"
import { useState } from "react"
import { useForm } from "react-hook-form"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { z } from "zod"

import { oneTimeToken } from "~/lib/auth"
import { ipcServices } from "~/lib/client"
import { setAuthSessionToken } from "~/lib/client-session"
import { handleSessionChanges } from "~/queries/auth"

const formSchema = z.object({
  token: z.string().min(1),
})

export function parseOneTimeTokenInput(rawInput: string): string {
  const trimmed = rawInput.trim()
  if (URL.canParse(trimmed)) {
    const urlObj = new URL(trimmed)
    const tokenParam = urlObj.searchParams.get("token")
    if (tokenParam) {
      return tokenParam.trim()
    }
  }
  const tokenMatch = trimmed.match(/[?&]token=([^&#\s]+)/)
  if (tokenMatch?.[1]) {
    return decodeURIComponent(tokenMatch[1])
  }
  if (trimmed.startsWith("auth?token=")) {
    return decodeURIComponent(trimmed.slice("auth?token=".length))
  }
  return trimmed
}

function extractSessionToken(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null
  const record =
    "data" in payload && payload.data && typeof payload.data === "object"
      ? (payload.data as Record<string, unknown>)
      : (payload as Record<string, unknown>)

  if (typeof record.sessionToken === "string" && record.sessionToken) {
    return record.sessionToken
  }
  if (typeof record.token === "string" && record.token) {
    return record.token
  }
  if (record.session && typeof record.session === "object" && "token" in record.session) {
    const { token } = record.session as { token?: unknown }
    if (typeof token === "string" && token) {
      return token
    }
  }
  return null
}

function extractAuthUser(payload: unknown): AuthUser | null {
  if (!payload || typeof payload !== "object") return null
  const record =
    "data" in payload && payload.data && typeof payload.data === "object"
      ? (payload.data as Record<string, unknown>)
      : (payload as Record<string, unknown>)
  if (record.user && typeof record.user === "object" && "id" in record.user) {
    const { id } = record.user as { id?: unknown }
    if (typeof id === "string") {
      return record.user as AuthUser
    }
  }
  return null
}

export async function applyOneTimeTokenAndLogin(rawInput: string): Promise<void> {
  const token = parseOneTimeTokenInput(rawInput)
  if (!token) {
    throw new Error("Empty token")
  }

  if (IN_ELECTRON && ipcServices?.auth?.applyOneTimeToken) {
    const res = await ipcServices.auth.applyOneTimeToken({ token })
    if (res?.error) {
      throw new Error(res.error.message || "Failed to apply one-time token")
    }
    const sessionToken = extractSessionToken(res)
    if (sessionToken) {
      setAuthSessionToken(sessionToken)
    }
    const authUser = extractAuthUser(res)
    if (authUser) {
      await userActions.upsertMany([
        {
          id: authUser.id,
          email: authUser.email ?? null,
          handle: authUser.handle ?? null,
          name: authUser.name ?? null,
          image: authUser.image ?? null,
          isMe: true,
          emailVerified: authUser.emailVerified ?? false,
          bio: authUser.bio ?? null,
          website: authUser.website ?? null,
          socialLinks: authUser.socialLinks ?? null,
        },
      ])
    }
    handleSessionChanges()
    return
  }

  const res = await oneTimeToken.apply({ token })
  if (res?.error) {
    throw new Error(res.error.message || res.error.statusText)
  }
  if (IN_ELECTRON) {
    const sessionToken = extractSessionToken(res)
    if (sessionToken) {
      setAuthSessionToken(sessionToken)
      await ipcServices?.auth?.setSessionToken?.(sessionToken)
    }
  }
  handleSessionChanges()
}

export const TokenModalContent = () => {
  const form = useForm<z.infer<typeof formSchema>>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      token: "",
    },
  })
  const { t } = useTranslation("common")
  const { t: tApp } = useTranslation("app")
  const [isLoading, setIsLoading] = useState(false)

  async function onSubmit(values: z.infer<typeof formSchema>) {
    setIsLoading(true)
    try {
      await applyOneTimeTokenAndLogin(values.token)
    } catch (e) {
      console.error("Failed to apply one-time token:", e)
      toast.error(tApp("login.apply_token_failed"))
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <div className="size-full overflow-hidden">
      <Form {...form}>
        <form
          onSubmit={form.handleSubmit(onSubmit)}
          className="w-[512px] max-w-full space-y-3 overflow-hidden px-0.5"
        >
          <p className="text-xs leading-relaxed text-text-secondary">
            在浏览器完成登录后，若未自动跳转回客户端，可在网页上复制登录链接（形如{" "}
            <code className="rounded bg-fill-secondary px-1 py-0.5 font-mono">
              folo://auth?token=...
            </code>{" "}
            ）或令牌粘贴到下方即可完成登录。
          </p>
          <FormField
            control={form.control}
            name="token"
            render={({ field }) => (
              <FormItem className="flex flex-col items-center gap-2 md:block">
                <FormControl>
                  <Input
                    autoFocus
                    className="mt-1 dark:text-zinc-200"
                    placeholder="folo://auth?token=xxx"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    {...field}
                  />
                </FormControl>
                <div className="h-5">
                  <FormMessage />
                </div>
              </FormItem>
            )}
          />
          <div className="center relative flex">
            <Button
              variant="primary"
              type="submit"
              disabled={!form.formState.isValid}
              isLoading={isLoading}
            >
              {t("words.submit")}
            </Button>
          </div>
        </form>
      </Form>
    </div>
  )
}
