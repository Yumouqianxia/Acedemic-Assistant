import type { HomeworkAnswerFill, HomeworkQuestion } from '../types/ai-homework'
import type { WebworkPage } from './webwork-auto-runner'
import { readWebworkFieldResults } from './webwork-field-results'
import { createHomeworkAnswerTools } from './homework-answer-fields'

// Runs in the guest. URLs returned to the app omit all authentication queries.
export function createWebworkPageTools(answerTools: ReturnType<typeof createHomeworkAnswerTools>, readResults?: typeof readWebworkFieldResults) {
  const clean = (text: string | null | undefined) => (text || '').replace(/\s+/g, ' ').trim()
  const pathInfo = (url: URL) => {
    const match = url.pathname.match(/^\/webwork2\/([^/]+)\/([^/]+)\/(\d+)\/?$/)
    return match ? { key: `${url.origin}${url.pathname.replace(/\/$/, '')}`,
      scope: `${url.origin}/webwork2/${match[1]}/${match[2]}/`, number: Number(match[3]) } : null
  }
  const nextLink = () => Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))
    .find(link => /^(?:next problem|下一题)$/i.test(clean(link.textContent)) && link.getAttribute('aria-disabled') !== 'true')
  const submitButton = (form: HTMLFormElement) => Array.from(form.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
    'button[name="submitAnswers"], input[type="submit"][name="submitAnswers"]',
  )).find(button => !button.disabled && button.form === form)
  const inspect = (): WebworkPage | null => {
    const url = new URL(location.href)
    const path = pathInfo(url)
    const root = document.querySelector('#problem_body')
    const form = root?.closest('form')
    const login = url.searchParams.get('user') || document.querySelector<HTMLInputElement>('input[name="user"],input[name="userName"]')?.value
    const account = url.searchParams.get('effectiveUser')
      || document.querySelector<HTMLInputElement>('input[name="effectiveUser"]')?.value || login || ''
    if (!path || !root || !(form instanceof HTMLFormElement) || !account || document.readyState === 'loading') return null
    const differentAccount = (u: URL) => ['user', 'effectiveUser'].some(name =>
      u.searchParams.getAll(name).some(v => v && v !== account))
    const conflict = differentAccount(url) || Array.from(form.querySelectorAll<HTMLInputElement>(
      'input[name="user"],input[name="userName"],input[name="effectiveUser"]',
    )).some(field => field.value && field.value !== account)
    const summary = (document.querySelector('#score_summary, .scoreSummary') || form).cloneNode(true) as Element
    summary.querySelectorAll('#problem_body, .problem-content, script, .hint, .solution').forEach(node => node.remove())
    const text = clean(summary.textContent)
    const feedback = Array.from(document.querySelectorAll(
      '#attemptResults tr, #attempt-results tr, #answerResults tr, #answer-results tr, .attemptResults tr, .attempt-results tr, .answer-result, .answer-feedback, .WeBWorK-Message, .answer-message, .grader-message, .alert-danger, .alert-warning',
    )).filter(e => !root.contains(e)).map(e => clean(e.textContent)
      .replace(/https?:\/\/\S+/gi, '[link]').replace(/(?:effectiveUser|user|key|token)=[^&\s]*/gi, '[redacted]').slice(0, 300))
      .filter(Boolean).slice(0, 16)
    const attemptsText = text.match(/You have attempted this problem\s+(\d+)\s+times?\./i)?.[1]
      || form.querySelector<HTMLInputElement>('#num_attempts, input[name="num_attempts"]')?.value
    const attempts = attemptsText && /^\d+$/.test(attemptsText) ? Number(attemptsText) : null
    const score = text.match(/Your overall recorded score is\s+([\d.]+)%/i)?.[1]
    const attemptScore = text.match(/You received a score of\s+([\d.]+)%\s+for this attempt/i)?.[1]
    const remaining = /no (?:more )?attempts? remaining/i.test(text) ? '0' : text.match(/You have\s+(\d+)\s+attempts?\s+remaining/i)?.[1]
    const unlimited = /unlimited attempts? remaining/i.test(text)
    const blocked = conflict || !!(login && account !== login) || /not recorded|will not be recorded|set is closed|closed to submissions/i.test(text)
    const next = nextLink()
    const nextUrl = next ? new URL(next.href, url) : null
    const nextPath = nextUrl && pathInfo(nextUrl)
    const safeNext = nextPath && nextPath.scope === path.scope && nextPath.number > path.number
      && (!nextUrl!.searchParams.has('effectiveUser') || nextUrl!.searchParams.get('effectiveUser') === account)
    let documentId = document.documentElement.getAttribute('data-campus-document')
    if (!documentId) {
      documentId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
      document.documentElement.setAttribute('data-campus-document', documentId)
    }
    return { ...path, account, documentId, unlimited, blocked, feedback, fieldResults: readResults?.(root),
      label: clean(document.querySelector('#page-title, h1')?.textContent) || `Problem ${path.number}`,
      attempts, remaining: remaining === undefined ? null : Number(remaining),
      score: score === undefined ? null : Number(score),
      attemptScore: attemptScore === undefined ? null : Number(attemptScore),
      canSubmit: Boolean(submitButton(form)), nextKey: safeNext ? nextPath.key : null }
  }
  const sameTarget = (form: HTMLFormElement, button: HTMLButtonElement | HTMLInputElement, page: WebworkPage) => {
    if ((button.formTarget && button.formTarget !== '_self') || (form.target && form.target !== '_self')) return false
    const targets = [form.action || location.href]
    if (button.hasAttribute('formaction')) targets.push(button.formAction)
    return targets.every(href => {
      const target = new URL(href, location.href)
      return !target.username && !target.password && pathInfo(target)?.key === page.key &&
        ['user', 'effectiveUser'].every(name => target.searchParams.getAll(name).every(v => v === page.account))
    })
  }
  const submit = (expected: WebworkPage, question: HomeworkQuestion, fills: HomeworkAnswerFill[], gradedRun = false) => {
    const page = inspect()
    const form = document.querySelector('#problem_body')?.closest('form')
    if (!page || !(form instanceof HTMLFormElement) || page.key !== expected.key || page.account !== expected.account
      || page.attempts === null || page.attempts !== expected.attempts || !page.canSubmit || page.remaining === 0 || page.blocked
      || (!gradedRun && page.attempts !== 0)
      || (gradedRun && (!expected.documentId || page.documentId !== expected.documentId || page.score === 100
        || page.remaining !== expected.remaining || (page.remaining === null && !page.unlimited)))
      || !answerTools.matches(question, fills) || !form.checkValidity()
      || form.hasAttribute('data-campus-auto-submitted')) return false
    const button = submitButton(form)
    if (!button || !sameTarget(form, button, page)) return false
    form.setAttribute('data-campus-auto-submitted', 'true')
    button.click()
    return true
  }
  const preview = (expected: WebworkPage, question: HomeworkQuestion, fills: HomeworkAnswerFill[]) => {
    const page = inspect()
    const root = document.querySelector('#problem_body')
    const form = root?.closest('form')
    if (!page || !(form instanceof HTMLFormElement) || !root || page.key !== expected.key || page.account !== expected.account
      || page.attempts === null || page.attempts !== expected.attempts || !expected.documentId || page.documentId !== expected.documentId
      || !answerTools.parts(root).some(part => part.locked) || !answerTools.matches(question, fills, true)
      || !form.checkValidity() || form.hasAttribute('data-campus-auto-previewed')) return false
    if (page.blocked) return false
    const button = Array.from(form.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
      'button[name="previewAnswers"], input[type="submit"][name="previewAnswers"]',
    )).find(button => !button.disabled && button.form === form)
    if (!button || !sameTarget(form, button, page)) return false
    form.setAttribute('data-campus-auto-previewed', 'true')
    button.click()
    return true
  }
  const next = (expected: WebworkPage) => {
    const page = inspect()
    const link = nextLink()
    if (!page || page.key !== expected.key || page.account !== expected.account
      || !page.nextKey || page.nextKey !== expected.nextKey || !link) return false
    link.click()
    return true
  }
  return { inspect, submit, next, preview }
}

const toolsScript = () => `(${createWebworkPageTools.toString()})((${createHomeworkAnswerTools.toString()})())`
export const getWebworkInspectScript = () =>
  `(${createWebworkPageTools.toString()})((${createHomeworkAnswerTools.toString()})(), (${readWebworkFieldResults.toString()})).inspect()`
export const getWebworkSubmitScript = (page: WebworkPage, question: HomeworkQuestion, fills: HomeworkAnswerFill[]) => {
  const target = { fillContext: question.fillContext, answerFields: question.answerFields }
  return `${toolsScript()}.submit(${JSON.stringify(page)},${JSON.stringify(target)},${JSON.stringify(fills)})`
}
// Only the explicitly authorized MCP run may retry a confirmed incorrect attempt.
export const getRunSubmitScript = (page: WebworkPage, question: HomeworkQuestion, fills: HomeworkAnswerFill[]) => {
  const target = { fillContext: question.fillContext, answerFields: question.answerFields }
  return `${toolsScript()}.submit(${JSON.stringify(page)},${JSON.stringify(target)},${JSON.stringify(fills)},true)`
}
export const getWebworkNextScript = (page: WebworkPage) => `${toolsScript()}.next(${JSON.stringify(page)})`
export const getWebworkPreviewScript = (page: WebworkPage, question: HomeworkQuestion, fills: HomeworkAnswerFill[]) =>
  `${toolsScript()}.preview(${JSON.stringify(page)},${JSON.stringify({ fillContext: question.fillContext, answerFields: question.answerFields })},${JSON.stringify(fills)})`
export const getWebworkAnswersMatchScript = (question: HomeworkQuestion, fills: HomeworkAnswerFill[]) =>
  `(${createHomeworkAnswerTools.toString()})().matches(${JSON.stringify({ fillContext: question.fillContext, answerFields: question.answerFields })},${JSON.stringify(fills)})`
