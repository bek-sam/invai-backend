import { tmpdir } from "node:os";
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { logger } from "../../lib/log";
import { stripPii } from "../pii";
import { ASSISTANT_MAX_ITERATIONS } from "../prompts";
import { anthropicProvider } from "./anthropic";
import type {
  AiProvider,
  AssistantFinal,
  AssistantRun,
  AssistantStreamEvent,
  ProviderAssistantEvent,
} from "./types";

/*
 * Local-demo provider (AI_PROVIDER=claude-subscription, development only; env.ts refuses it in
 * production). The assistant runs through the Claude Agent SDK on the developer's own Claude
 * Code login (claude.ai subscription), so no API key is used and nothing is billed per token.
 *
 * Locked down: no built-in Claude Code tools (no shell, no files), no user/project settings or
 * CLAUDE.md, no other MCP servers, no saved session. The model sees only the shop's read-only,
 * company-scoped assistant tools, exactly the set the API provider gets.
 *
 * Usage is reported as zero: a subscription is not metered per token, so the shop's AI credits
 * and the spend breaker don't move. Structured routes (listings, trademark) are not covered and
 * stay on the mock via the gateway.
 */

const log = logger("ai:claude-subscription");

/** Claude Code model alias; "opus" resolves to the newest Opus the subscription offers. */
export const SUBSCRIPTION_MODEL = "opus";
const SERVER = "shop";

/** The child CLI must use the claude.ai login, never an API key from this process. */
function childEnv(): Record<string, string | undefined> {
  const e: Record<string, string | undefined> = { ...process.env };
  delete e.ANTHROPIC_API_KEY;
  delete e.ANTHROPIC_AUTH_TOKEN;
  delete e.OPENAI_API_KEY;
  e.CLAUDE_AGENT_SDK_CLIENT_APP = "invai-local-demo/1.0";
  return e;
}

function promptOf(run: AssistantRun): string {
  const past = run.history.map((m) => `<${m.role}>\n${stripPii(m.text)}\n</${m.role}>`).join("\n");
  const now = `(Current time: ${run.now.toISOString()})`;
  return past
    ? `Earlier in this conversation:\n${past}\n\nNew question:\n${stripPii(run.message)}\n\n${now}`
    : `${stripPii(run.message)}\n\n${now}`;
}

async function* assistant(
  run: AssistantRun,
): AsyncGenerator<ProviderAssistantEvent, AssistantFinal> {
  const pending: AssistantStreamEvent[] = [];
  const server = createSdkMcpServer({
    name: SERVER,
    version: "1.0.0",
    alwaysLoad: true,
    tools: run.tools.map((t) =>
      tool(t.name, t.description, t.input.shape, async (args) => {
        const input = args as Record<string, unknown>;
        pending.push({ type: "tool_call", name: t.name, input });
        try {
          const out = await t.run(input);
          pending.push({ type: "tool_result", name: t.name, summary: out.summary, meta: out.meta });
          return { content: [{ type: "text" as const, text: JSON.stringify(out.data) }] };
        } catch (err) {
          log.warn("assistant tool failed", { tool: t.name, error: String(err) });
          return {
            content: [{ type: "text" as const, text: "This lookup failed. Answer without it." }],
            isError: true,
          };
        }
      }),
    ),
  });

  const abort = new AbortController();
  const system = [
    run.system,
    run.context ?? "",
    "Format answers in Markdown: short paragraphs, bullet lists, and tables for comparisons. " +
      `Get numbers only from the ${SERVER} tools; never invent figures.`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const q = query({
    prompt: promptOf(run),
    options: {
      model: SUBSCRIPTION_MODEL,
      systemPrompt: system,
      tools: [],
      mcpServers: { [SERVER]: server },
      strictMcpConfig: true,
      allowedTools: run.tools.map((t) => `mcp__${SERVER}__${t.name}`),
      permissionMode: "dontAsk",
      settingSources: [],
      persistSession: false,
      includePartialMessages: true,
      maxTurns: ASSISTANT_MAX_ITERATIONS,
      cwd: tmpdir(),
      env: childEnv(),
      abortController: abort,
    },
  });

  let model: string = SUBSCRIPTION_MODEL;
  try {
    for await (const msg of q) {
      while (pending.length) yield pending.shift() as AssistantStreamEvent;
      if (msg.type === "system" && msg.subtype === "init") {
        model = msg.model;
      } else if (msg.type === "stream_event") {
        const ev = msg.event;
        if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
          yield { type: "text", text: ev.delta.text };
        } else if (ev.type === "message_start") {
          // A new model turn after a tool call: keep its text apart from the previous turn's.
          yield { type: "text", text: "" };
        }
      } else if (msg.type === "result") {
        while (pending.length) yield pending.shift() as AssistantStreamEvent;
        if (msg.subtype !== "success" || msg.is_error) {
          const detail = msg.subtype === "success" ? msg.result : msg.subtype;
          throw new Error(`Claude (subscription) could not answer: ${detail}`);
        }
        break;
      }
    }
  } finally {
    abort.abort();
  }
  return {
    usage: { tokensIn: 0, tokensOut: 0, cacheReadTokens: 0 },
    model: `${model} (subscription)`,
    stopReason: "end_turn",
  };
}

/**
 * Named "anthropic" (it is Claude, and ai_jobs.provider has no other Claude value). The gateway
 * hands this provider the assistant only; `structured` is never reached in subscription mode.
 */
export const claudeSubscriptionProvider: AiProvider = {
  name: "anthropic",
  structured: (prompt, vars, images) => anthropicProvider.structured(prompt, vars, images),
  assistant: (run) => assistant(run),
};
