// A tool that answers with a PDF (PdfPages, box:voice say). Claude Code saves an MCP tool's PDF to a file and gives the model
// only its path, which costs a chat another step to open and a side thread cannot open. So the PDF is kept here while the answer
// is on its way, and put into the tool's result, as the document block the model reads.
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import type { ToolAnswer } from "../backend";

/** The most such a slice may weigh (base64): the API refuses a request past 32 MB. */
const MAX_CHARS = 20 * 1024 * 1024;
/** The last few, by the answer's text. */
const kept = new Map<string, string>();

export function keepPdf(answer: ToolAnswer): ToolAnswer {
  const pdf = answer.resources?.find((r) => r.mimeType === "application/pdf");
  if (!pdf) return answer;
  if (pdf.blob.length > MAX_CHARS) return { ok: false, text: "Those pages are too big to show together. Ask for fewer pages." };
  kept.delete(answer.text);
  kept.set(answer.text, pdf.blob);
  if (kept.size > 8) kept.delete(kept.keys().next().value!);
  const { resources: _, ...rest } = answer;
  return rest;
}

/** The tools it is for (PostToolUse). */
export const PDF_TOOLS = "mcp__vault_chat__PdfPages|mcp__vault_chat__PluginAct";
export const showPdf: HookCallback = async (input) => {
  const said = (input as { tool_response?: unknown }).tool_response;
  if (!Array.isArray(said)) return {};
  const key = String(said[0]?.text ?? "");
  const data = kept.get(key);
  if (!data) return {};
  return { hookSpecificOutput: { hookEventName: "PostToolUse" as const, updatedToolOutput: [...said, { type: "document", source: { type: "base64", media_type: "application/pdf", data } }] } };
};
