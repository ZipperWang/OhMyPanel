export type Delimiter = ',' | ';' | '\t' | '|'

const MAX_ROWS = 10_000
const MAX_COLUMNS = 256
const MAX_CELL_LENGTH = 4096
const DETECTION_CHARACTERS = 64 * 1024
const DETECTION_ROWS = 32

export function parseDelimitedText(content: string, delimiter: Delimiter): {
  rows: string[][]
  columnCount: number
  malformedRow: number | null
  truncated: boolean
} {
  const rows: string[][] = []
  let columnCount = 0
  let malformedRow: number | null = null
  let truncated = false
  let row: string[] = []
  let field = ''
  let fieldTruncated = false
  let state: 'start' | 'unquoted' | 'quoted' | 'closed' = 'start'
  let recordStart = content.charCodeAt(0) === 0xfeff ? 1 : 0

  for (let index = recordStart; index <= content.length; index++) {
    const char = index < content.length ? content[index] : undefined
    if (state === 'quoted' && char !== undefined) {
      if (char === '"') {
        if (content[index + 1] !== '"') {
          state = 'closed'
          continue
        }
        index++
      }
    } else if (char === delimiter || char === '\n' || char === '\r' || char === undefined) {
      if (char === undefined && recordStart === index) break
      if (state === 'quoted') malformedRow ??= rows.length + 1
      if (row.length < MAX_COLUMNS) {
        row.push(field)
      } else {
        truncated = true
      }
      field = ''
      fieldTruncated = false
      state = 'start'
      if (char === delimiter) continue

      if (char === '\r' && content[index + 1] === '\n') index++
      rows.push(row)
      columnCount = Math.max(columnCount, row.length)
      row = []
      recordStart = index + 1
      if (rows.length === MAX_ROWS && recordStart < content.length) {
        truncated = true
        break
      }
      continue
    } else if (state === 'start' && char === '"') {
      state = 'quoted'
      continue
    } else {
      if (char === '"' || state === 'closed') malformedRow ??= rows.length + 1
      state = 'unquoted'
    }

    if (row.length === MAX_COLUMNS || fieldTruncated) continue
    if (field.length < MAX_CELL_LENGTH) {
      field += char
    } else {
      const last = field.charCodeAt(MAX_CELL_LENGTH - 1)
      if (last >= 0xd800 && last <= 0xdbff) field = field.slice(0, -1)
      fieldTruncated = true
      truncated = true
    }
  }

  return { rows, columnCount, malformedRow, truncated }
}

export function detectDelimiter(content: string, preferred: Delimiter): Delimiter {
  const sample = content.slice(0, DETECTION_CHARACTERS)
  const candidates: Delimiter[] = [',', ';', '\t', '|']
  let best = preferred
  let bestScore = 0

  for (const candidate of candidates) {
    const { rows, malformedRow } = parseDelimitedText(sample, candidate)
    if (sample.length < content.length && (!/[\r\n]$/.test(sample) || malformedRow === rows.length)) rows.pop()
    const widths = new Map<number, number>()
    let records = 0
    let matching = 0

    for (const row of rows.slice(0, DETECTION_ROWS)) {
      if (row.length === 1 && row[0] === '') continue
      records++
      if (row.length < 2) continue
      const count = (widths.get(row.length) ?? 0) + 1
      widths.set(row.length, count)
      matching = Math.max(matching, count)
    }

    if (matching === 0) continue
    const malformedSample = malformedRow !== null && malformedRow <= Math.min(rows.length, DETECTION_ROWS)
    const score = matching / records + (matching > 1 ? 1 : 0) - (malformedSample ? 0.5 : 0)
    if (score > bestScore || (score === bestScore && candidate === preferred)) {
      best = candidate
      bestScore = score
    }
  }

  return best
}
