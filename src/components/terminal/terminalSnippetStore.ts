export interface TerminalSnippet {
  id: string
  name: string
  command: string
}

export const TERMINAL_SNIPPETS_KEY = 'ohmypanel.terminal.snippets.v1'
export const SNIPPET_NAME_LIMIT = 80
export const SNIPPET_COMMAND_LIMIT = 4000

export function isTerminalSnippetCommand(command: string): boolean {
  return command.length <= SNIPPET_COMMAND_LIMIT
    && Boolean(command.trim())
    && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(command)
}

export function readTerminalSnippets(): TerminalSnippet[] {
  let stored: unknown
  try {
    stored = JSON.parse(localStorage.getItem(TERMINAL_SNIPPETS_KEY) ?? '[]')
  } catch {
    return []
  }
  if (!Array.isArray(stored)) return []

  const snippets: TerminalSnippet[] = []
  const ids = new Set<string>()
  for (const entry of stored) {
    if (!entry || typeof entry !== 'object') continue
    const { id, name, command } = entry
    if (typeof id !== 'string' || !id || ids.has(id) ||
        typeof name !== 'string' || !name.trim() || name.length > SNIPPET_NAME_LIMIT ||
        typeof command !== 'string' || !isTerminalSnippetCommand(command)) continue
    snippets.push({ id, name: name.trim(), command })
    ids.add(id)
  }
  return snippets
}
