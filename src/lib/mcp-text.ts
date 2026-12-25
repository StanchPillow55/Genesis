/** The text blocks of an MCP tool result, joined. Other kinds of content are left out. */
export function mcpText(result: object, separator = ""): string {
  const content = "content" in result ? result.content : null;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join(separator);
}
