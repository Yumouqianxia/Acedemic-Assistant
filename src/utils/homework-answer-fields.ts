import type { HomeworkAnswerField, HomeworkAnswerFill, HomeworkFillResult, HomeworkQuestion } from '../types/ai-homework'

// Serialized into the isolated guest page. All browser helpers stay in this closure.
export function createHomeworkAnswerTools() {
  type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
  type MathEditor = Element & { input?: Control; mathField?: { latex: (value: string) => unknown } }
  const mathEditor = (input: Control) => {
    const editors = (window as Window & { answerQuills?: Record<string, MathEditor> }).answerQuills
    const editor = editors?.[input.id || input.name]
      || document.getElementById(`mq-answer-${input.id || input.name}`) as MathEditor | null
    return editor && (editor.input === input || input.parentElement?.contains(editor)) ? editor : null
  }
  const clean = (value: string | null | undefined) => (value || '').replace(/\s+/g, ' ').trim()
  const placeholder = (option: HTMLOptionElement) => option.disabled || option.hidden || option.value === ''
    || /^(?:select(?:\s+(?:one|an?\s+(?:answer|option)))?|choose(?:\s+(?:one|an?\s+(?:answer|option)))?|please\s+(?:select|choose).*|请选择.*|选择|\?+|-+|—+)(?:\s*\.{3})?$/i.test(clean(option.textContent))
  const controls = (root: Element) => Array.from(root.querySelectorAll<Control>('input, textarea, select'))
    .filter(input => input.name && !input.disabled && !('readOnly' in input && input.readOnly)
      && !input.closest('.mq-editable-field, .mq-textarea, .hint, .solution')
      && ['text', 'number', 'textarea', 'select-one', 'radio', 'checkbox'].includes(input.type))
  const current = (inputs: Control[]) => inputs.filter(input =>
    input instanceof HTMLSelectElement ? Boolean(input.selectedOptions[0] && !placeholder(input.selectedOptions[0]))
      : input instanceof HTMLInputElement && ['radio', 'checkbox'].includes(input.type) ? input.checked : Boolean(input.value),
  ).map(input => input.value)

  // A locked scaffold section has a heading but the server omits its body.
  // Collapsed sections with a body are still readable and must be included.
  const parts = (root: Element) => Array.from(root.querySelectorAll('.section-div')).map((section, index) => {
    const header = section.querySelector('.accordion-header, .card-header')
    const body = section.querySelector('.accordion-body, .card-body')
    const panel = body?.closest('.accordion-collapse, .collapse') || body
    const locked = Boolean(header?.classList.contains('cannotopen') && !header.classList.contains('iscorrect')
      || !body?.textContent?.trim() && !body?.querySelector('input, select, textarea, img'))
    return { id: section.id || `part-${index + 1}`, title: clean(header?.textContent) || `Part ${index + 1}`,
      locked, collapsed: !locked && !header?.classList.contains('cannotopen') && Boolean(panel
        && (getComputedStyle(panel).display === 'none' || panel.hasAttribute('hidden') || panel.classList.contains('collapsing'))) }
  })

  const expand = async (root: Element) => {
    for (const section of Array.from(root.querySelectorAll('.section-div'))) {
      const header = section.querySelector('.accordion-header, .card-header')
      if (header?.classList.contains('cannotopen')) continue
      const body = section.querySelector('.accordion-body, .card-body')
      const panel = body?.closest('.accordion-collapse, .collapse') || body
      if (!panel || !section.contains(panel)) continue
      const closed = () => getComputedStyle(panel).display === 'none' || panel.hasAttribute('hidden')
        || panel.classList.contains('collapsing')
      if (!closed()) continue
      // Use WeBWorK's real accordion button so its event handlers and math
      // editors are initialized. Never click an answer/preview/submit button.
      const button = header?.querySelector('button[type="button"]')
      if (!(button instanceof HTMLButtonElement) || button.disabled || button.getAttribute('aria-disabled') === 'true') {
        throw new Error('无法展开题目的所有 part，未填写或提交，请先手动展开。')
      }
      if (!panel.classList.contains('collapsing')) button.click()
      for (let wait = 0; closed() && wait < 40; wait++) await new Promise(resolve => setTimeout(resolve, 50))
      if (!root.isConnected || closed()) throw new Error('题目 part 未能展开或页面已变化，请重新读取。')
    }
    if (parts(root).some(part => part.collapsed)) throw new Error('仍有 part 处于折叠状态，未正式提交。')
  }

  const describe = (root: Element): HomeworkAnswerField[] => {
    const groups = new Map<string, Control[]>()
    for (const input of controls(root)) groups.set(input.name, [...groups.get(input.name) || [], input])
    return [...groups].filter(([, inputs]) => inputs.length === 1 || ['radio', 'checkbox'].includes(inputs[0].type)).map(([name, inputs]) => {
      const first = inputs[0]
      const kind = first instanceof HTMLSelectElement ? 'select' : first.type as HomeworkAnswerField['kind']
      const label = clean(first.getAttribute('aria-label') || first.labels?.[0]?.textContent) || name
      const options = first instanceof HTMLSelectElement
        ? Array.from(first.options).filter(option => !placeholder(option)).map(option => ({ value: option.value, label: clean(option.textContent) }))
        : ['radio', 'checkbox'].includes(kind)
          ? inputs.map(input => ({ value: input.value, label: clean(input.labels?.[0]?.textContent || input.closest('label')?.textContent) }))
          : []
      return { name, kind, label, options, currentValues: current(inputs), mathInput: Boolean(mathEditor(first)?.mathField) }
    })
  }

  const fingerprint = (root: Element) => {
    const clone = root.cloneNode(true) as Element
    clone.querySelectorAll('input, textarea, select, script, .mq-editable-field, .mq-math-mode, .mq-selectable, .mq-sr-only, .hint, .solution')
      .forEach(node => node.remove())
    const value = clean(clone.textContent) + Array.from(clone.querySelectorAll('img')).map(img => img.getAttribute('src')).join('|')
    let hash = 2166136261
    for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619)
    return (hash >>> 0).toString(36)
  }

  const context = (root: Element) => {
    const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    root.setAttribute('data-campus-answer-root', token)
    return { token, path: `${location.origin}${location.pathname}`, fingerprint: fingerprint(root) }
  }

  const locate = (question: Pick<HomeworkQuestion, 'fillContext'>) => {
    const ctx = question.fillContext
    const root = ctx && Array.from(document.querySelectorAll('[data-campus-answer-root]'))
      .find(node => node.getAttribute('data-campus-answer-root') === ctx.token)
    if (!root || `${location.origin}${location.pathname}` !== ctx?.path || fingerprint(root) !== ctx.fingerprint) {
      return null
    }
    return root
  }

  const matches = (question: Pick<HomeworkQuestion, 'fillContext' | 'answerFields'>, fills: HomeworkAnswerFill[], allowLocked = false) => {
    const root = locate(question)
    if (!root || parts(root).some(part => part.collapsed || !allowLocked && part.locked)) return false
    const fields = describe(root)
    return fields.length > 0 && fields.length === fills.length && new Set(fills.map(item => item.field)).size === fields.length
      && fields.every(field => {
        const expected = fills.find(item => item.field === field.name)
        const original = question.answerFields?.find(item => item.name === field.name)
        return expected && new Set(expected.values).size === expected.values.length
          && (original?.kind !== 'letter' || validLetter(original, expected.values))
          && JSON.stringify([...field.currentValues].sort()) === JSON.stringify([...expected.values].sort())
      })
  }

  const validLetter = (field: HomeworkAnswerField, values: string[]) =>
    values.length === 1 && /^[A-Z]$/.test(values[0]) && field.options.some(option => option.value === values[0])

  const fill = async (question: Pick<HomeworkQuestion, 'fillContext' | 'answerFields'>, fills: HomeworkAnswerFill[], overwrite: boolean): Promise<HomeworkFillResult> => {
    const root = locate(question)
    if (!root) return { filled: 0, skipped: fills.length, message: '题目页面已变化，请重新读取并解答。' }
    await expand(root)
    if (!locate(question)) return { filled: 0, skipped: fills.length, message: '展开后题目已变化，请重新读取并解答。' }
    const fields = describe(root)
    const inputs = controls(root)
    const plans: Array<{ fill: HomeworkAnswerFill; targets: Control[] }> = []
    let skipped = 0
    const names = new Set<string>()
    for (const item of fills) {
      const field = fields.find(field => field.name === item.field)
      const original = question.answerFields?.find(field => field.name === item.field)
      const targets = inputs.filter(input => input.name === item.field)
      if (!field || !original || names.has(item.field) || !Array.isArray(item.values)
        || new Set(item.values).size !== item.values.length
        || item.values.some(value => typeof value !== 'string' || value.length > 4096)
        || (field.kind !== 'checkbox' && item.values.length !== 1)
        || (original.kind === 'letter' && (field.kind !== 'text' || !validLetter(original, item.values)))
        || (['select', 'radio', 'checkbox'].includes(field.kind) && item.values.some(value => !field.options.some(option => option.value === value)))
        || (!field.options.length && !item.values[0]?.trim())
        || (field.mathInput && original.kind !== 'letter' && (!item.latex || item.latex.length > 4096))
        || (field.kind === 'number' && !Number.isFinite(Number(item.values[0])))) {
        return { filled: 0, skipped: fills.length, message: '答案与输入框不能可靠匹配，请手动填写。' }
      }
      names.add(item.field)
      // Do not overwrite work entered while the AI request was in flight.
      if ((!overwrite && field.currentValues.length)
        || JSON.stringify(field.currentValues) !== JSON.stringify(original.currentValues)) {
        skipped++
        continue
      }
      // WeBWorK can attach MathQuill even to letter answer boxes. The validated
      // letter is already valid LaTeX; don't use a separate model-supplied value.
      plans.push({ fill: original.kind === 'letter' ? { ...item, latex: item.values[0] } : item, targets })
    }
    let filled = 0
    for (const { fill: item, targets } of plans) {
      for (const input of targets) {
        const choice = input instanceof HTMLInputElement && ['checkbox', 'radio'].includes(input.type)
        if (choice) input.checked = item.values.includes(input.value)
        else {
          const editor = mathEditor(input)
          if (editor?.mathField && item.latex) editor.mathField.latex(item.latex)
          const prototype = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype
            : input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
          Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(input, item.values[0])
        }
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new Event('change', { bubbles: true }))
      }
      filled++
    }
    return { filled, skipped, message: `已填入 ${filled} 个答案框${skipped ? `，保留 ${skipped} 个已有答案` : ''}，请检查后手动提交。` }
  }
  return { describe, context, fill, matches, parts, expand }
}

export function getHomeworkAnswerFillScript(question: HomeworkQuestion, fills: HomeworkAnswerFill[], overwrite = false) {
  const target = { fillContext: question.fillContext, answerFields: question.answerFields }
  return `(${createHomeworkAnswerTools.toString()})().fill(${JSON.stringify(target)},${JSON.stringify(fills)},${JSON.stringify(overwrite)})`
}
