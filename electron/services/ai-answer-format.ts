import type { HomeworkAnswerFill, HomeworkQuestion } from '../../src/types/ai-homework'

// Some providers return the numbered answer list but omit the structured block.
// Only recover an explicit, complete list for a single identified matching bank.
function readNumberedLetters(answer: string, question: HomeworkQuestion): HomeworkAnswerFill[] {
  const fields = [...(question.answerFields ?? [])].sort((a, b) => (a.matchingRow ?? 0) - (b.matchingRow ?? 0))
  if (fields.length < 2 || fields.some((field, i) => field.kind !== 'letter' || field.matchingRow !== i + 1
    || field.options.map(option => option.value).join('') !== fields[0].options.map(option => option.value).join(''))) return []
  const lines = answer.split(/\r?\n/)
  const heading = lines.findIndex(line => /^##\s+答案\s*$/.test(line.trim()))
  if (heading < 0) return []
  const byRow = new Map<number, string>()
  for (const line of lines.slice(heading + 1)) {
    if (/^#{1,6}\s/.test(line.trim())) break
    if (!line.trim()) continue
    const item = line.trim().match(/^(\d+)[.)、:：]\s*(?:\*\*([a-z])\*\*|`([a-z])`|([a-z]))\s*$/i)
    if (!item) return []
    const row = Number(item[1])
    const letter = (item[2] || item[3] || item[4]).toUpperCase()
    if (byRow.has(row) || !fields[row - 1]?.options.some(option => option.value === letter)) return []
    byRow.set(row, letter)
  }
  if (byRow.size !== fields.length) return []
  return fields.map((field, i) => ({ field: field.name, values: [byRow.get(i + 1)!] }))
}

export function parseAnswerFills(response: string, question: HomeworkQuestion) {
  const blocks = [...response.matchAll(/```answer-fields\s*([\s\S]*?)```/gi)]
  const answer = response.replace(/```answer-fields\s*[\s\S]*?```/gi, '').trim()
  const fills: HomeworkAnswerFill[] = []
  if (!answer) return { answer, fills }
  if (!blocks.length && !/```answer-fields/i.test(response)) return { answer, fills: readNumberedLetters(answer, question) }
  if (blocks.length !== 1 || blocks[0][1].length > 32_000) return { answer, fills }
  try {
    const data: unknown = JSON.parse(blocks[0][1])
    if (!data || typeof data !== 'object' || !('answers' in data) || !Array.isArray(data.answers)
      || data.answers.length > 64) return { answer, fills }
    if (!data.answers.length) return { answer, fills: readNumberedLetters(answer, question) }
    const seen = new Set<string>()
    for (const entry of data.answers) {
      if (!entry || typeof entry !== 'object') return { answer, fills: [] }
      const { field, values, latex } = entry as Record<string, unknown>
      const target = question.answerFields?.find(target => target.name === field)
      if (typeof field !== 'string' || !target || seen.has(field) || !Array.isArray(values)
        || new Set(values).size !== values.length
        || values.length > 64 || values.some(value => typeof value !== 'string' || value.length > 4096)
        || (target.kind !== 'checkbox' && values.length !== 1)
        || (['select', 'radio', 'checkbox'].includes(target.kind) && values.some(value => !target.options.some(option => option.value === value)))
        || (!target.options.length && !values[0]?.trim())
        || (target.kind === 'number' && !Number.isFinite(Number(values[0])))
        || (latex !== undefined && (typeof latex !== 'string' || latex.length > 4096))
        || (target.mathInput && target.kind !== 'letter' && (typeof latex !== 'string' || !latex.trim()))) return { answer, fills: [] }
      if (target.kind === 'letter') {
        const letter = values[0].trim()
        if (!/^[a-z]$/i.test(letter) || !target.options.some(option => option.value === letter.toUpperCase())) return { answer, fills: [] }
        seen.add(field)
        fills.push({ field, values: [letter.toUpperCase()] })
        continue
      }
      seen.add(field)
      fills.push({ field, values, ...(typeof latex === 'string' ? { latex } : {}) })
    }
  } catch { return { answer, fills: [] } }
  return { answer, fills }
}
