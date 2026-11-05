import type { HomeworkAnswerFill, HomeworkFillResult, HomeworkQuestion, HomeworkSolveResult } from '../types/ai-homework'
import type { WebworkPage } from './webwork-auto-runner'

type PartsAdapter = {
  inspect: () => Promise<WebworkPage | null>
  extract: () => Promise<HomeworkQuestion[]>
  solve: (question: HomeworkQuestion) => Promise<HomeworkSolveResult>
  fill: (question: HomeworkQuestion, fills: HomeworkAnswerFill[]) => Promise<HomeworkFillResult>
  preview: (page: WebworkPage, question: HomeworkQuestion, fills: HomeworkAnswerFill[]) => Promise<boolean>
  matches: (question: HomeworkQuestion, fills: HomeworkAnswerFill[]) => Promise<boolean>
  update: (message: string) => void
  check: () => void
  wait: () => Promise<void>
}

// Preview may reveal scaffold parts without recording a submission. Never retry
// an unchanged stage or guess a locked body, and retain previously filled work.
export async function prepareWebworkParts(page: WebworkPage, initial: HomeworkQuestion, adapter: PartsAdapter) {
  if (page.attempts === null) throw new Error('无法确认当前提交次数，分段作答已暂停。')
  let question = initial
  let currentPage = page
  const retained = new Map<string, HomeworkAnswerFill>()
  for (const field of initial.answerFields || []) {
    if (field.currentValues.length) retained.set(field.name, { field: field.name, values: field.currentValues })
  }
  const explanations: string[] = []
  const samePage = (current: WebworkPage | null) => {
    if (!current || current.key !== page.key || current.account !== page.account || current.attempts !== page.attempts) {
      throw new Error('题目、账号或提交次数已变化，分段作答已暂停。')
    }
    return current
  }
  for (let stage = 0; stage < 20; stage++) {
    adapter.check()
    samePage(await adapter.inspect())
    adapter.check()
    const fields = question.answerFields || []
    for (const [name, fill] of retained) {
      const field = fields.find(field => field.name === name)
      if (!field || JSON.stringify([...field.currentValues].sort()) !== JSON.stringify([...fill.values].sort())) {
        throw new Error('已填写的部分发生变化，已暂停，请检查后重新读取。')
      }
    }
    const pending = fields.filter(field => !retained.has(field.name))
    if (!pending.length) throw new Error('没有读取到新的可作答部分，未正式提交。')
    adapter.update(`正在解答第 ${stage + 1} 阶段，完整读取所有可用 part…`)
    const result = await adapter.solve({ ...question, answerFields: pending })
    adapter.check()
    samePage(await adapter.inspect())
    adapter.check()
    const names = new Set(result.fills.map(fill => fill.field))
    if (result.fills.length !== pending.length || names.size !== pending.length || pending.some(field => !names.has(field.name))) {
      throw new Error('答案未完整覆盖当前所有 part（含多选框），未正式提交，请检查。')
    }
    const filled = await adapter.fill(question, result.fills)
    adapter.check()
    if (filled.filled !== pending.length || filled.skipped) throw new Error(`分段作答已暂停，未正式提交：${filled.message}`)
    for (const fill of result.fills) retained.set(fill.field, fill)
    explanations.push(result.answer)
    const fills = fields.map(field => retained.get(field.name)!)
    const locked = question.parts?.filter(part => part.locked) || []
    if (!locked.length) {
      if (!await adapter.matches(question, fills)) throw new Error('各 part 的答案未完整填入或页面已变化，未正式提交。')
      adapter.check()
      return { question, result: { ...result, answer: explanations.join('\n\n---\n\n'), fills } }
    }
    adapter.update(`正在预览已填答案以解锁 ${locked.map(part => part.title).join('、')}；尚未正式提交…`)
    // A preview can navigate before executeJavaScript returns. Wait for its new
    // document even if the old execution context has already been destroyed.
    let clicked: boolean | null = null
    try { clicked = await adapter.preview(currentPage, question, fills) } catch { /* Verify the resulting document below. */ }
    adapter.check()
    if (clicked === false) throw new Error('无法安全预览以解锁后续 part，未正式提交。')
    let next: HomeworkQuestion | undefined
    const started = Date.now()
    for (let poll = 0; poll < 90 && Date.now() - started < 45_000; poll++) {
      adapter.check()
      let candidate: WebworkPage | null = null
      try { candidate = await adapter.inspect() } catch { /* Navigation in progress. */ }
      if (candidate) {
        samePage(candidate)
        if (candidate.documentId && candidate.documentId !== currentPage.documentId) {
          const questions = await adapter.extract()
          adapter.check()
          if (questions.length !== 1) throw new Error('预览后未能完整读取题目，未正式提交。')
          next = questions[0]
          currentPage = candidate
          break
        }
      }
      await adapter.wait()
    }
    if (!next) throw new Error('预览结果未确认，已暂停，未正式提交。')
    const nextLocked = new Set(next.parts?.filter(part => part.locked).map(part => part.id))
    if (locked.every(part => nextLocked.has(part.id))) {
      throw new Error('预览后后续 part 仍未解锁，可能前一部分有误或课程禁止预览解锁；已暂停，不重复尝试或正式提交。')
    }
    question = next
  }
  throw new Error('分段数量超过处理上限，已暂停，未正式提交。')
}
