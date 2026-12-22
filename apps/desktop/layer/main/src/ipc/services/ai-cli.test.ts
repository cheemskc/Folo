import { describe, expect, it } from "vitest"

import {
  buildCliSpawnSpec,
  createCliOutputParser,
  normalizeCliModel,
  parseAgyModelsOutput,
  parseClaudeModelCatalogDocument,
  parseCodexConfigDefaultModel,
  parseCodexModelsCache,
  sanitizeCliStderr,
} from "./ai-cli"

describe("Local AI CLI helpers", () => {
  it("normalizes default/auto model names to undefined", () => {
    expect(normalizeCliModel(null)).toBeUndefined()
    expect(normalizeCliModel("")).toBeUndefined()
    expect(normalizeCliModel("default")).toBeUndefined()
    expect(normalizeCliModel("AUTO")).toBeUndefined()
    expect(normalizeCliModel("gpt-5")).toBe("gpt-5")
  })

  it("builds non-interactive spawn specs for codex, agy, and claude", () => {
    const codex = buildCliSpawnSpec({
      cli: "codex-cli",
      prompt: "Summarize this",
      system: "Be concise.",
      model: "o3",
    })
    expect(codex.args).toContain("exec")
    expect(codex.args).toContain("--json")
    expect(codex.args).toContain("--ephemeral")
    expect(codex.args).toContain("-m")
    expect(codex.args).toContain("o3")
    expect(codex.args.at(-1)).toBe("-")
    expect(codex.stdinPrompt).toContain("Be concise.")
    expect(codex.stdinPrompt).toContain("Summarize this")

    const agy = buildCliSpawnSpec({
      cli: "agy-cli",
      prompt: "Translate this",
      model: "default",
    })
    expect(agy.args).toContain("--output-format")
    expect(agy.args).toContain("stream-json")
    expect(agy.args).toContain("--disable-slash-commands")
    expect(agy.args).not.toContain("--model")
    expect(agy.args.at(-1)).toBe("-p=Translate this")
    expect(agy.stdinPrompt).toBeUndefined()

    const claude = buildCliSpawnSpec({
      cli: "claude-cli",
      prompt: "Explain this",
      system: "Answer in Chinese.",
      model: "sonnet",
    })
    expect(claude.args).toContain("-p")
    expect(claude.args).toContain("--include-partial-messages")
    expect(claude.args).toContain("--no-session-persistence")
    expect(claude.args).toContain("--model")
    expect(claude.args).toContain("sonnet")
    expect(claude.args).toContain("--system-prompt")
    expect(claude.args).toContain("Answer in Chinese.")
    expect(claude.stdinPrompt).toBe("Explain this")
  })

  it("parses codex JSONL events without duplicating streamed item text", () => {
    const parser = createCliOutputParser("codex-cli")
    expect(parser.parseLine('{"type":"thread.started","thread_id":"t1"}')).toEqual([])
    expect(
      parser.parseLine(
        '{"type":"item.updated","item":{"id":"item_0","type":"agent_message","text":"Hello"}}',
      ),
    ).toEqual([{ type: "delta", deltaType: "text", delta: "Hello" }])
    expect(
      parser.parseLine(
        '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Hello World"}}',
      ),
    ).toEqual([{ type: "delta", deltaType: "text", delta: " World" }])
    expect(parser.hasEmittedText()).toBe(true)
  })

  it("parses agy stream-json deltas and falls back to result.response when needed", () => {
    const parser = createCliOutputParser("agy-cli")
    expect(
      parser.parseLine(
        '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"Hello "}}',
      ),
    ).toEqual([{ type: "delta", deltaType: "text", delta: "Hello " }])
    expect(
      parser.parseLine(
        '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"World"}}',
      ),
    ).toEqual([{ type: "delta", deltaType: "text", delta: "World" }])
    // Result should not duplicate already-streamed deltas
    expect(
      parser.parseLine('{"event":"result","result":{"status":"SUCCESS","response":"Hello World"}}'),
    ).toEqual([])

    const fallbackParser = createCliOutputParser("agy-cli")
    expect(
      fallbackParser.parseLine(
        '{"event":"result","result":{"status":"SUCCESS","response":"Only result"}}',
      ),
    ).toEqual([{ type: "delta", deltaType: "text", delta: "Only result" }])
  })

  it("parses claude stream-json deltas and detects API billing errors", () => {
    const parser = createCliOutputParser("claude-cli")
    expect(
      parser.parseLine(
        '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"Thinking..."}}}',
      ),
    ).toEqual([{ type: "delta", deltaType: "reasoning", delta: "Thinking..." }])
    expect(
      parser.parseLine(
        '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Answer"}}}',
      ),
    ).toEqual([{ type: "delta", deltaType: "text", delta: "Answer" }])

    const errorParser = createCliOutputParser("claude-cli")
    expect(
      errorParser.parseLine(
        '{"type":"assistant","is_api_error_message":true,"error":"billing_error","message":{"content":[{"type":"text","text":"Credit balance is too low"}]}}',
      ),
    ).toEqual([{ type: "error", message: "Credit balance is too low" }])
    // Subsequent result error does not emit a duplicate error
    expect(
      errorParser.parseLine(
        '{"type":"result","is_error":true,"result":"Credit balance is too low"}',
      ),
    ).toEqual([])
  })

  it("sanitizes noisy HTML stderr responses", () => {
    const cleaned = sanitizeCliStderr(
      "ERROR: <html><head><style>body{color:red}</style></head><body><h1>503</h1><p>Proxy down</p></body></html>",
    )
    expect(cleaned).toBe("ERROR: 503 Proxy down")
  })

  it("parses available models from agy, codex, and claude local sources", () => {
    const agyModels = parseAgyModelsOutput(
      [
        "Fetching available models...",
        "gemini-4-neon-high\tGemini Neon (High)",
        "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
      ].join("\n"),
    )
    expect(agyModels).toEqual([
      { id: "gemini-4-neon-high", label: "Gemini Neon (High)" },
      { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" },
    ])

    const codexDefault = parseCodexConfigDefaultModel(
      '# comment\nmodel = "gpt-6-luna"\n[plugins."pdf"]\nmodel = "ignored"\n',
    )
    expect(codexDefault).toBe("gpt-6-luna")

    const codexModels = parseCodexModelsCache(
      JSON.stringify({
        models: [
          { slug: "hidden-m", display_name: "Hidden", visibility: "hide", priority: 1 },
          { slug: "gpt-5.6-luna", display_name: "GPT-5.6-Luna", visibility: "list", priority: 4 },
          { slug: "gpt-6-luna", display_name: "GPT-6-Luna", visibility: "list", priority: 2 },
        ],
      }),
      codexDefault,
    )
    expect(codexModels).toEqual([
      { id: "gpt-6-luna", label: "GPT-6-Luna", isDefault: true },
      { id: "gpt-5.6-luna", label: "GPT-5.6-Luna" },
    ])

    const claudeModels = parseClaudeModelCatalogDocument(
      JSON.stringify({
        surfaces: {
          cc: {
            model_selector_state: [{ id: "cc", model: "claude-opus-5-6" }],
            model_selector_config: [
              {
                id: "cc",
                models: [
                  { id: "claude-sonnet-5-6", name: "Sonnet 5.6" },
                  { id: "claude-opus-5-6", name: "Opus 5.6" },
                ],
              },
            ],
          },
        },
      }),
    )
    expect(claudeModels).toEqual([
      { id: "claude-opus-5-6", label: "Opus 5.6", isDefault: true },
      { id: "claude-sonnet-5-6", label: "Sonnet 5.6" },
    ])
  })
})
