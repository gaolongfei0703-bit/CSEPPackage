const NATIVE_ROLE = 'You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.'
const NATIVE_DOCS = 'Pi documentation (read only when the user asks about pi itself, its SDK, extensions, themes, skills, or TUI):'
const NATIVE_END = '- Always read pi .md files completely and follow links to related docs (e.g., tui.md for TUI API details)'
const PRODUCT_CONTEXT = '当前任务在宇彤枢云中执行。请根据本轮可用工具和权限帮助用户。'
const FIXED_TRANSLATIONS = new Map<string, string>([
  [NATIVE_ROLE, PRODUCT_CONTEXT],
  ['Available tools:', '可用工具：'],
  ['In addition to the tools above, you may have access to other custom tools depending on the project.', '除上述工具外，你可能还可以使用项目提供的其他自定义工具。'],
  ['Guidelines:', '指南：'],
  ['- Use bash for file operations like ls, rg, find', '- 使用 bash 进行 ls、rg、find 等文件操作。'],
  ['- Be concise in your responses', '- 回复简洁。'],
  ['- Show file paths clearly when working with files', '- 操作文件时清楚展示文件路径。'],
])

export function isPiNativeSystemPrompt(prompt: string): boolean {
  return prompt === NATIVE_ROLE || prompt.startsWith(`${NATIVE_ROLE}\n\nAvailable tools:\n`)
}

/** Adapt the SDK-owned header without editing appended instructions or skills. */
export function translatePiNativeSystemPrompt(prompt: string): string {
  if (!isPiNativeSystemPrompt(prompt)) return prompt
  const heading = `\n\n${NATIVE_DOCS}\n`
  const docsStart = prompt.indexOf(heading)
  const headingEnd = docsStart + heading.length
  const endLine = `\n${NATIVE_END}`
  const docsEnd = docsStart < 0 ? -1 : prompt.indexOf(endLine, headingEnd)
  const boundary = docsEnd + endLine.length
  // Only remove the known SDK section; never consume following paragraphs to find its end.
  if (docsEnd < 0 || prompt.slice(headingEnd, docsEnd).includes('\n\n') ||
      (boundary < prompt.length && prompt[boundary] !== '\n')) {
    return PRODUCT_CONTEXT + prompt.slice(NATIVE_ROLE.length)
  }
  const header = prompt.slice(0, docsStart).split('\n').map(line => FIXED_TRANSLATIONS.get(line) ?? line)
    .join('\n').replace('可用工具：\n(none)', '可用工具：\n无')
  const tail = prompt.slice(boundary).replace(/(^|\n)Current working directory: ([^\r\n]*)$/, '$1当前工作目录：$2')
  return header + tail
}
