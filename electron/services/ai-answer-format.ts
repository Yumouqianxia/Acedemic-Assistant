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
  const issues: string[] = []
  const finish = (accepted = fills) => {
    const missing = (question.answerFields || []).filter(field => !accepted.some(fill => fill.field === field.name))
    return { answer, fills: accepted, fillIssues: [...issues,
      ...missing.map(field => `未获得有效答案：${field.label} [${field.name}]`)] }
  }
  if (!answer) return finish()
  if (!blocks.length && !/```answer-fields/i.test(response)) return finish(readNumberedLetters(answer, question))
  if (blocks.length !== 1 || blocks[0][1].length > 32_000) {
    issues.push('结构化答案缺失、重复或过长'); return finish()
  }
  try {
    const data: unknown = JSON.parse(blocks[0][1])
    if (!data || typeof data !== 'object' || !('answers' in data) || !Array.isArray(data.answers)
      || data.answers.length > 64) return finish()
    if (!data.answers.length) return finish(readNumberedLetters(answer, question))
    const seen = new Set<string>()
    for (const entry of data.answers) {
      if (!entry || typeof entry !== 'object') return finish([])
      const { field, values, latex } = entry as Record<string, unknown>
      const target = question.answerFields?.find(target => target.name === field)
      if (typeof field !== 'string' || !target || seen.has(field)) {
        issues.push('模型返回了未知或重复的答案字段'); return finish([])
      }
      seen.add(field)
      if (!Array.isArray(values) || values.length > 64 || new Set(values).size !== values.length
        || values.some(value => typeof value !== 'string' || value.length > 4096)
        || (target.kind !== 'checkbox' && values.length !== 1)
        || (!target.options.length && !values[0]?.trim())
        || (target.kind === 'number' && !Number.isFinite(Number(values[0])))
        || (latex !== undefined && (typeof latex !== 'string' || latex.length > 4096))
        || (target.mathInput && target.kind !== 'letter' && (typeof latex !== 'string' || !latex.trim()))) {
        issues.push(`${target.label} [${field}]：答案数量或格式无效，数学答案可能缺少 LaTeX`); continue
      }
      if (target.kind === 'letter') {
        const letter = values[0].trim().toUpperCase()
        if (!/^[A-Z]$/.test(letter) || !target.options.some(option => option.value === letter)) {
          issues.push(`${target.label} [${field}]：必须填写 ${target.options.map(option => option.value).join('/')} 中的一个字母`); continue
        }
        fills.push({ field, values: [letter] }); continue
      }
      let normalized: string[] = values
      if (['select', 'radio', 'checkbox'].includes(target.kind)) {
        const clean = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase()
        // Prefer exact platform values. Only translate a label when it uniquely
        // names an option within THIS group; never guess or copy another bank.
        const mapped = values.map(value => {
          if (target.options.some(option => option.value === value)) return value
          if (target.kind !== 'checkbox') return null
          const matches = target.options.filter(option => clean(option.label) === clean(value))
          return matches.length === 1 ? matches[0].value : null
        })
        if (mapped.some(value => value === null) || new Set(mapped).size !== mapped.length) {
          issues.push(`${target.label} [${field}]：选项不能唯一对应本组的网页选项值`); continue
        }
        normalized = mapped as string[]
      }
      fills.push({ field, values: normalized, ...(typeof latex === 'string' ? { latex } : {}) })
    }
  } catch { issues.push('结构化答案 JSON 无法解析'); return finish([]) }
  return finish()
}
