export type FieldResult = {
  field: string
  status: 'correct' | 'incorrect' | 'partial' | 'unknown'
  message?: string
}

// Serialized and evaluated in the WeBWorK document. PG marks controls by name
// and publishes JSON response labels on feedback buttons. Never infer a mapping
// from row order, colors, submitted text or the number of wrong answers.
export function readWebworkFieldResults(root: Element): FieldResult[] {
  type Status = FieldResult['status']
  const evidence = new Map<string, Set<Status>>()
  const notes = new Map<string, string>()
  const mark = (name: string, status: Status) => evidence.get(name)?.add(status)
  const tokens = (name: string, classes: string[]) => {
    for (const value of classes) {
      if (value === 'correct' || value === 'incorrect' || value === 'unknown') mark(name, value)
      if (value === 'partially-correct') mark(name, 'partial')
      if (value === 'correct-only') mark(name, 'unknown')
    }
  }
  const controls = root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
    'input[name],select[name],textarea[name]')
  for (const input of Array.from(controls)) {
    if (!input.name || !['text', 'number', 'textarea', 'select-one', 'radio', 'checkbox'].includes(input.type)
      || input.closest('.hint,.solution,.mq-editable-field,.popover')) continue
    if (!evidence.has(input.name)) evidence.set(input.name, new Set())
    if (input instanceof HTMLInputElement && ['radio','checkbox'].includes(input.type) && !input.checked) continue
    tokens(input.name, Array.from(input.classList))
  }
  // Only use result-table rows with an explicit identifier and a separate result cell.
  // A submitted expression may itself contain the words "correct" or "incorrect".
  for (const row of Array.from(document.querySelectorAll<HTMLElement>(
    '#attemptResults tr, #attempt-results tr, #answerResults tr, #answer-results tr, .attemptResults tr, .attempt-results tr',
  ))) {
    if (root.contains(row) || row.closest('.hint,.solution,.popover')) continue
    const field = row.dataset.answerLabel || row.dataset.answerName
    if (!field || !evidence.has(field)) continue
    const result = row.querySelector('.result, .answer-result, [data-column="result"]')
    if (!result) continue
    tokens(field, Array.from(result.classList))
    const label = result.textContent?.trim().toLowerCase()
    if (label === 'correct' || label === 'incorrect' || label === 'unknown') mark(field, label)
    if (label === 'partially correct') mark(field, 'partial')
  }
  for (const btn of Array.from(root.querySelectorAll<HTMLElement>('.ww-feedback-btn[data-answer-labels]'))) {
    if (btn.closest('.hint,.solution,.popover')) continue
    let labels: unknown
    try { labels = JSON.parse(btn.dataset.answerLabels || '') } catch { continue }
    if (!Array.isArray(labels) || !labels.length || labels.some(x => typeof x !== 'string')) continue
    // A response group may be scored as a unit. Failure does not identify
    // which component failed, even when PG decorates every component in red.
    if (labels.length > 1) {
      for (const name of labels) if (!evidence.get(name)?.has('correct')) mark(name, 'unknown')
      continue
    }
    const name = labels[0]
    if (!evidence.has(name)) continue
    const title = (btn.getAttribute('aria-label') || '').trim().toLowerCase()
    tokens(name, (btn.dataset.bsCustomClass || '').split(/\s+/))
    if (btn.hasAttribute('data-show-correct-only') || btn.classList.contains('btn-preview') ||
      /^(unknown|answer preview|未知|预览)/.test(title)) mark(name, 'unknown')
    if (btn.classList.contains('btn-correct') || /^correct(?: with message)?$/.test(title)) mark(name, 'correct')
    if (btn.classList.contains('btn-incorrect') || /^incorrect(?: with message)?$/.test(title)) mark(name, 'incorrect')
    // PG also uses btn-partially-correct when the result is explicitly Unknown.
    if (/^\d+(?:\.\d+)?%\s+correct\b/.test(title)) mark(name, 'partial')
    const content = btn.dataset.bsContent
    if (content && content.length <= 64000) {
      // Inert template, no popover clicks or execution. Exclude previews and answer keys.
      const template = document.createElement('template')
      template.innerHTML = content
      template.content.querySelectorAll('script,style,.d-none,[hidden],.reveal-correct-btn,.solution,.hint').forEach(node => node.remove())
      const note = template.content.querySelector('.feedback-message')?.textContent?.replace(/\s+/g, ' ').trim()
        .replace(/https?:\/\/\S+/gi, '[link]').replace(/(?:effectiveUser|user|key|token)=[^&\s]*/gi, '[redacted]').slice(0, 300)
      if (note) notes.set(name, note)
    }
  }
  return [...evidence].filter(([, statuses]) => statuses.size).map(([field, statuses]) => {
    const status: Status = statuses.size === 1 ? [...statuses][0] : 'unknown'
    const message = (status === 'incorrect' || status === 'partial') && notes.get(field)
    return { field, status, ...(message ? {message} : {}) }
  })
}
