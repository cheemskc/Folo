import { execFile } from "node:child_process"
import { accessSync, constants as fsConstants, readdirSync, readFileSync } from "node:fs"
import os from "node:os"
import process from "node:process"
import { promisify } from "node:util"

import path from "pathe"

const execFileAsync = promisify(execFile)

export type LocalAICliKind = "codex-cli" | "agy-cli" | "claude-cli"

export interface LocalCliModelInfo {
  id: string
  label: string
  isDefault?: boolean
}

export interface LocalCliDetectionItem {
  cli: LocalAICliKind
  command: string
  installed: boolean
  executablePath: string | null
}

export interface CliSpawnSpec {
  args: string[]
  stdinPrompt?: string
}

export type ParsedCliEvent =
  | {
      type: "delta"
      deltaType: "text" | "reasoning"
      delta: string
    }
  | {
      type: "error"
      message: string
    }

export const CLI_DEFAULT_COMMANDS: Record<LocalAICliKind, string> = {
  "codex-cli": "codex",
  "agy-cli": "agy",
  "claude-cli": "claude",
}

const MAX_ARGV_PROMPT_CHARS = 200_000

const getAugmentedPathEntries = (envPath?: string): string[] => {
  const home = os.homedir()
  const delimiter = process.platform === "win32" ? ";" : ":"
  const existing = (envPath ?? process.env.PATH ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean)

  const extra =
    process.platform === "win32"
      ? []
      : [
          "/opt/homebrew/bin",
          "/opt/homebrew/sbin",
          "/usr/local/bin",
          "/usr/local/sbin",
          path.join(home, ".local/bin"),
          path.join(home, ".npm-global/bin"),
          path.join(home, ".volta/bin"),
          path.join(home, ".bun/bin"),
          path.join(home, ".cargo/bin"),
          path.join(home, ".claude/local"),
          "/usr/bin",
          "/bin",
        ]

  const seen = new Set<string>()
  const merged: string[] = []
  for (const dir of [...existing, ...extra]) {
    if (!seen.has(dir)) {
      seen.add(dir)
      merged.push(dir)
    }
  }
  return merged
}

export const buildAugmentedCliEnv = (cli: LocalAICliKind): NodeJS.ProcessEnv => {
  const delimiter = process.platform === "win32" ? ";" : ":"
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: getAugmentedPathEntries(process.env.PATH).join(delimiter),
    NO_COLOR: "1",
  }

  // Allow spawning Claude Code cleanly even if Folo itself was launched inside a Claude Code terminal
  if (cli === "claude-cli") {
    delete env.CLAUDECODE
    delete env.CLAUDE_CODE_ENTRYPOINT
  }

  return env
}

const isExecutableFile = (filePath: string): boolean => {
  try {
    accessSync(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

const expandHomePrefix = (inputPath: string): string => {
  if (inputPath === "~") return os.homedir()
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(os.homedir(), inputPath.slice(2))
  }
  return inputPath
}

export const resolveCliExecutable = (
  cli: LocalAICliKind,
  customCommandOrPath?: string | null,
): string | null => {
  const raw = customCommandOrPath?.trim()
  const commandName = raw || CLI_DEFAULT_COMMANDS[cli]
  const expanded = expandHomePrefix(commandName)

  if (expanded.includes("/") || expanded.includes("\\")) {
    return isExecutableFile(expanded) ? expanded : null
  }

  const candidateNames =
    process.platform === "win32" ? [`${expanded}.cmd`, `${expanded}.exe`, expanded] : [expanded]

  for (const dir of getAugmentedPathEntries(process.env.PATH)) {
    for (const name of candidateNames) {
      const candidate = path.join(dir, name)
      if (isExecutableFile(candidate)) {
        return candidate
      }
    }
  }

  return null
}

export const detectAllLocalClis = (): Record<LocalAICliKind, LocalCliDetectionItem> => {
  const entries = (Object.keys(CLI_DEFAULT_COMMANDS) as LocalAICliKind[]).map((cli) => {
    const command = CLI_DEFAULT_COMMANDS[cli]
    const executablePath = resolveCliExecutable(cli)
    return [
      cli,
      {
        cli,
        command,
        installed: Boolean(executablePath),
        executablePath,
      },
    ] as const
  })

  return Object.fromEntries(entries) as Record<LocalAICliKind, LocalCliDetectionItem>
}

export const parseAgyModelsOutput = (stdout: string): LocalCliModelInfo[] => {
  const seen = new Set<string>()
  const models: LocalCliModelInfo[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("Fetching ") || line.startsWith("Usage:")) continue
    const tabParts = line.split("\t").map((part) => part.trim())
    const id = tabParts[0] || ""
    if (!id || /\s/.test(id) || seen.has(id)) continue
    seen.add(id)
    const label = tabParts[1] || id
    models.push({ id, label })
  }
  return models
}

export const parseCodexConfigDefaultModel = (tomlContent: string): string | null => {
  for (const rawLine of tomlContent.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    if (line.startsWith("[")) break
    const match = /^model\s*=\s*["']([^"']+)["']/.exec(line)
    if (match?.[1]) {
      return match[1].trim()
    }
  }
  return null
}

export const parseCodexModelsCache = (
  jsonContent: string,
  defaultModel?: string | null,
): LocalCliModelInfo[] => {
  try {
    const parsed = JSON.parse(jsonContent) as {
      models?: Array<{
        slug?: string
        display_name?: string
        visibility?: string
        priority?: number
      }>
    }
    const items = (parsed.models ?? [])
      .filter((m) => typeof m.slug === "string" && m.slug.trim() && m.visibility !== "hide")
      .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))

    const seen = new Set<string>()
    const result: LocalCliModelInfo[] = []

    if (defaultModel) {
      const matched = items.find((m) => m.slug === defaultModel)
      seen.add(defaultModel)
      result.push({
        id: defaultModel,
        label: matched?.display_name || defaultModel,
        isDefault: true,
      })
    }

    for (const item of items) {
      const slug = item.slug!.trim()
      if (seen.has(slug)) continue
      seen.add(slug)
      result.push({
        id: slug,
        label: item.display_name?.trim() || slug,
      })
    }

    return result
  } catch {
    return defaultModel ? [{ id: defaultModel, label: defaultModel, isDefault: true }] : []
  }
}

export const parseClaudeModelCatalogDocument = (
  catalogDocJson: string,
  overrideDefaultModel?: string | null,
): LocalCliModelInfo[] => {
  try {
    const doc = JSON.parse(catalogDocJson) as {
      surfaces?: {
        cc?: {
          model_selector_state?: Array<{ id?: string; model?: string }>
          model_selector_config?: Array<{
            id?: string
            models?: Array<{ id?: string; name?: string; short_name?: string }>
          }>
        }
      }
    }

    const cc = doc.surfaces?.cc
    const stateDefault =
      cc?.model_selector_state?.find((s) => s.id === "cc")?.model ??
      cc?.model_selector_state?.[0]?.model
    const defaultId = overrideDefaultModel?.trim() || stateDefault?.trim() || null

    const configEntry =
      cc?.model_selector_config?.find((c) => c.id === "cc") ?? cc?.model_selector_config?.[0]
    const catalogModels = (configEntry?.models ?? []).filter(
      (m) => typeof m.id === "string" && m.id.trim(),
    )

    const seen = new Set<string>()
    const result: LocalCliModelInfo[] = []

    if (defaultId) {
      const matched = catalogModels.find((m) => m.id === defaultId)
      seen.add(defaultId)
      result.push({
        id: defaultId,
        label: matched?.name?.trim() || defaultId,
        isDefault: true,
      })
    }

    for (const item of catalogModels) {
      const id = item.id!.trim()
      if (seen.has(id)) continue
      seen.add(id)
      result.push({
        id,
        label: item.name?.trim() || id,
      })
    }

    return result
  } catch {
    return []
  }
}

const listCodexModelsFromDisk = (): LocalCliModelInfo[] => {
  const codexDir = path.join(os.homedir(), ".codex")
  let defaultModel: string | null = null

  try {
    const configToml = readFileSync(path.join(codexDir, "config.toml"), "utf8")
    defaultModel = parseCodexConfigDefaultModel(configToml)
  } catch {
    // Ignore missing config.toml
  }

  try {
    const cacheJson = readFileSync(path.join(codexDir, "models_cache.json"), "utf8")
    const parsed = parseCodexModelsCache(cacheJson, defaultModel)
    if (parsed.length > 0) return parsed
  } catch {
    // Ignore missing models_cache.json
  }

  return defaultModel ? [{ id: defaultModel, label: defaultModel, isDefault: true }] : []
}

const listClaudeModelsFromDisk = (): LocalCliModelInfo[] => {
  const claudeDir = path.join(os.homedir(), ".claude")
  let overrideDefault: string | null = null

  for (const filename of ["settings.local.json", "settings.json"]) {
    try {
      const raw = readFileSync(path.join(claudeDir, filename), "utf8")
      const parsed = JSON.parse(raw) as { model?: string }
      if (typeof parsed.model === "string" && parsed.model.trim()) {
        overrideDefault = parsed.model.trim()
        break
      }
    } catch {
      // Ignore missing settings file
    }
  }

  try {
    const catalogDir = path.join(claudeDir, "cache/model-catalog")
    const files = readdirSync(catalogDir).filter(
      (name) =>
        name.startsWith("published-") && name !== "published-floor.json" && name.endsWith(".json"),
    )
    for (const file of files) {
      try {
        const outer = JSON.parse(readFileSync(path.join(catalogDir, file), "utf8")) as {
          documentBytes?: string
        }
        if (typeof outer.documentBytes === "string" && outer.documentBytes.length > 0) {
          const decoded = Buffer.from(outer.documentBytes, "base64").toString("utf8")
          const models = parseClaudeModelCatalogDocument(decoded, overrideDefault)
          if (models.length > 0) return models
        }
      } catch {
        // Try next catalog file
      }
    }
  } catch {
    // Ignore missing catalog cache
  }

  const fallbacks: LocalCliModelInfo[] = [
    { id: "sonnet", label: "Claude Sonnet (alias)" },
    { id: "opus", label: "Claude Opus (alias)" },
    { id: "haiku", label: "Claude Haiku (alias)" },
  ]
  if (overrideDefault && !fallbacks.some((item) => item.id === overrideDefault)) {
    return [{ id: overrideDefault, label: overrideDefault, isDefault: true }, ...fallbacks]
  }
  return fallbacks
}

export const listLocalCliModels = async (
  cli: LocalAICliKind,
  customCommandOrPath?: string | null,
): Promise<LocalCliModelInfo[]> => {
  if (cli === "codex-cli") {
    return listCodexModelsFromDisk()
  }

  if (cli === "claude-cli") {
    return listClaudeModelsFromDisk()
  }

  // agy-cli: query live available models via `agy models`
  const executablePath = resolveCliExecutable(cli, customCommandOrPath)
  if (!executablePath) {
    return []
  }

  try {
    const { stdout } = await execFileAsync(executablePath, ["models"], {
      cwd: os.tmpdir(),
      env: buildAugmentedCliEnv(cli),
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
    })
    return parseAgyModelsOutput(stdout)
  } catch {
    return []
  }
}

export const normalizeCliModel = (model?: string | null): string | undefined => {
  const trimmed = model?.trim()
  if (!trimmed) return undefined
  const lower = trimmed.toLowerCase()
  if (lower === "default" || lower === "auto") return undefined
  return trimmed
}

const composeCombinedPrompt = (prompt: string, system?: string): string => {
  const trimmedSystem = system?.trim()
  if (!trimmedSystem) return prompt
  return `System instructions:\n${trimmedSystem}\n\nUser request:\n${prompt}`
}

export const buildCliSpawnSpec = (input: {
  cli: LocalAICliKind
  prompt: string
  system?: string
  model?: string | null
}): CliSpawnSpec => {
  const model = normalizeCliModel(input.model)

  if (input.cli === "codex-cli") {
    const args = [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--ephemeral",
      "--sandbox",
      "read-only",
      "--color",
      "never",
    ]
    if (model) {
      args.push("-m", model)
    }
    args.push("-")
    return {
      args,
      stdinPrompt: composeCombinedPrompt(input.prompt, input.system),
    }
  }

  if (input.cli === "agy-cli") {
    const combined = composeCombinedPrompt(input.prompt, input.system)
    const safePrompt =
      combined.length > MAX_ARGV_PROMPT_CHARS
        ? `${combined.slice(0, MAX_ARGV_PROMPT_CHARS)}\n\n[Truncated due to length limit]`
        : combined

    const args = ["--output-format", "stream-json", "--disable-slash-commands"]
    if (model) {
      args.push("--model", model)
    }
    args.push(`-p=${safePrompt}`)
    return { args }
  }

  // claude-cli
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--no-session-persistence",
    "--tools",
    "",
  ]
  if (model) {
    args.push("--model", model)
  }
  if (input.system?.trim()) {
    args.push("--system-prompt", input.system.trim())
  }
  return {
    args,
    stdinPrompt: input.prompt,
  }
}

export const sanitizeCliStderr = (raw: string): string => {
  const cleaned = raw
    .replaceAll(/<style[\s\S]*?<\/style>/gi, " ")
    .replaceAll(/<[^>]+>/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim()
  return cleaned.slice(0, 400)
}

interface CodexEvent {
  type?: string
  message?: string
  error?: { message?: string } | string
  delta?: string
  item_id?: string
  item?: {
    id?: string
    type?: string
    text?: string
  }
}

interface AgyEvent {
  event?: string
  message?: string
  error?: { message?: string } | string
  step_update?: {
    step_type?: string
    text_delta?: string
    thinking_delta?: string
    thought_delta?: string
  }
  result?: {
    status?: string
    response?: string
    error?: string
    message?: string
  }
}

interface ClaudeEvent {
  type?: string
  is_error?: boolean
  is_api_error_message?: boolean
  error?: string | { message?: string }
  result?: string
  event?: {
    type?: string
    delta?: {
      type?: string
      text?: string
      thinking?: string
    }
  }
  message?: {
    content?: Array<{
      type?: string
      text?: string
      thinking?: string
    }>
  }
}

const extractErrorMessage = (error: unknown, fallback: string): string => {
  if (typeof error === "string" && error.trim()) return error.trim()
  if (error && typeof error === "object" && "message" in error) {
    const msg = (error as { message?: unknown }).message
    if (typeof msg === "string" && msg.trim()) return msg.trim()
  }
  return fallback
}

export interface CliOutputParser {
  parseLine: (line: string) => ParsedCliEvent[]
  hasEmittedText: () => boolean
  hasReportedError: () => boolean
}

export const createCliOutputParser = (cli: LocalAICliKind): CliOutputParser => {
  let emittedText = false
  let reportedError = false
  const codexItemAccumulated = new Map<string, string>()

  const emitNewSuffix = (
    itemKey: string,
    fullText: string,
    deltaType: "text" | "reasoning",
  ): ParsedCliEvent[] => {
    const previous = codexItemAccumulated.get(itemKey) ?? ""
    if (!fullText || fullText === previous) return []
    const delta = fullText.startsWith(previous) ? fullText.slice(previous.length) : fullText
    codexItemAccumulated.set(itemKey, fullText)
    if (!delta) return []
    if (deltaType === "text") emittedText = true
    return [{ type: "delta", deltaType, delta }]
  }

  return {
    hasEmittedText: () => emittedText,
    hasReportedError: () => reportedError,
    parseLine(rawLine: string): ParsedCliEvent[] {
      const line = rawLine.trim()
      if (!line || !line.startsWith("{")) return []

      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        return []
      }

      if (!parsed || typeof parsed !== "object") return []

      if (cli === "codex-cli") {
        const ev = parsed as CodexEvent
        if (ev.type === "error") {
          reportedError = true
          return [
            {
              type: "error",
              message: extractErrorMessage(ev.error ?? ev.message, "Codex CLI returned an error"),
            },
          ]
        }
        if (ev.type === "turn.failed") {
          reportedError = true
          return [
            {
              type: "error",
              message: extractErrorMessage(ev.error ?? ev.message, "Codex CLI turn failed"),
            },
          ]
        }

        if (
          (ev.type === "item.completed" || ev.type === "item.updated") &&
          ev.item &&
          typeof ev.item.text === "string"
        ) {
          const itemKey = ev.item.id || `${ev.item.type ?? "item"}`
          if (ev.item.type === "agent_message") {
            return emitNewSuffix(itemKey, ev.item.text, "text")
          }
          if (ev.item.type === "reasoning") {
            return emitNewSuffix(itemKey, ev.item.text, "reasoning")
          }
        }

        if (ev.type === "item.delta" && typeof ev.delta === "string" && ev.delta.length > 0) {
          const itemKey = ev.item_id || ev.item?.id || "agent_message"
          const previous = codexItemAccumulated.get(itemKey) ?? ""
          codexItemAccumulated.set(itemKey, previous + ev.delta)
          emittedText = true
          return [{ type: "delta", deltaType: "text", delta: ev.delta }]
        }

        return []
      }

      if (cli === "agy-cli") {
        const ev = parsed as AgyEvent
        if (ev.event === "error") {
          reportedError = true
          return [
            {
              type: "error",
              message: extractErrorMessage(
                ev.error ?? ev.message,
                "Antigravity CLI returned an error",
              ),
            },
          ]
        }

        if (ev.event === "step_update" && ev.step_update?.step_type === "agent_response") {
          const events: ParsedCliEvent[] = []
          const reasoningDelta = ev.step_update.thinking_delta || ev.step_update.thought_delta
          if (typeof reasoningDelta === "string" && reasoningDelta.length > 0) {
            events.push({ type: "delta", deltaType: "reasoning", delta: reasoningDelta })
          }
          if (
            typeof ev.step_update.text_delta === "string" &&
            ev.step_update.text_delta.length > 0
          ) {
            emittedText = true
            events.push({ type: "delta", deltaType: "text", delta: ev.step_update.text_delta })
          }
          return events
        }

        if (ev.event === "result" && ev.result) {
          if (ev.result.status && ev.result.status !== "SUCCESS") {
            reportedError = true
            const message =
              ev.result.error ||
              ev.result.message ||
              ev.result.response ||
              `Antigravity CLI failed (${ev.result.status})`
            return [{ type: "error", message }]
          }
          if (
            !emittedText &&
            typeof ev.result.response === "string" &&
            ev.result.response.length > 0
          ) {
            emittedText = true
            return [{ type: "delta", deltaType: "text", delta: ev.result.response }]
          }
        }

        return []
      }

      // claude-cli
      const ev = parsed as ClaudeEvent
      if (ev.type === "stream_event" && ev.event?.type === "content_block_delta") {
        const delta = ev.event.delta
        if (
          delta?.type === "text_delta" &&
          typeof delta.text === "string" &&
          delta.text.length > 0
        ) {
          emittedText = true
          return [{ type: "delta", deltaType: "text", delta: delta.text }]
        }
        if (
          delta?.type === "thinking_delta" &&
          typeof delta.thinking === "string" &&
          delta.thinking.length > 0
        ) {
          return [{ type: "delta", deltaType: "reasoning", delta: delta.thinking }]
        }
        return []
      }

      if (ev.type === "assistant") {
        const blocks = ev.message?.content ?? []
        const text = blocks
          .filter((block) => block.type === "text" && typeof block.text === "string")
          .map((block) => block.text ?? "")
          .join("")

        if (ev.is_api_error_message || ev.error) {
          reportedError = true
          return [
            {
              type: "error",
              message:
                text.trim() || extractErrorMessage(ev.error, "Claude CLI returned an API error"),
            },
          ]
        }

        if (!emittedText && text.length > 0) {
          emittedText = true
          return [{ type: "delta", deltaType: "text", delta: text }]
        }
        return []
      }

      if (ev.type === "result") {
        if (ev.is_error) {
          if (reportedError) return []
          reportedError = true
          return [
            {
              type: "error",
              message:
                typeof ev.result === "string" && ev.result.trim()
                  ? ev.result.trim()
                  : "Claude CLI execution failed",
            },
          ]
        }
        if (!emittedText && typeof ev.result === "string" && ev.result.length > 0) {
          emittedText = true
          return [{ type: "delta", deltaType: "text", delta: ev.result }]
        }
      }

      return []
    },
  }
}
