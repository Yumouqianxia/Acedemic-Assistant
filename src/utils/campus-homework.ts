import type { AgentRequest, Reply } from '../../mcp/tools'
import type { HomeworkQuestion, HomeworkAnswerFill, HomeworkFillResult, HomeworkSolveResult } from '../types/ai-homework'
import { parseAnswerFills } from '../../electron/services/ai-answer-format'

type Page = {
  source: string
  busy(): boolean
  current(): HomeworkQuestion | null
  version(): number
  read(index?: number): Promise<{ count: number; configured: boolean }>
  solve(question: HomeworkQuestion, feedback?: string): Promise<HomeworkSolveResult>
  present(result: HomeworkSolveResult, message: string): void
  fill(question: HomeworkQuestion, answers: HomeworkAnswerFill[]): Promise<HomeworkFillResult>
  diagnostic?(): string | undefined
  autoFill(): boolean
  status(message: string): void
  setBusy(busy: boolean): void
}
const error = (code: string, message: string): Reply => ({ code, message })
const stale = () => error('STALE', 'The page or selection changed. Read the question again; do not reuse old answers.')
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value))

// Do not send source URLs, session-dependent DOM handles or full HTML to an agent.
export function questionData(q: HomeworkQuestion) {
  const images: string[] = []
  let budget = 6_000_000
  const diagrams = q.images.map(({ alt, dataUrl }) => {
    if (!dataUrl || dataUrl.length > budget || !/^data:image\/(png|jpeg|webp|gif);base64,/i.test(dataUrl)) return { alt, available: false }
    budget -= dataUrl.length
    return { alt, available: true, attachment: images.push(dataUrl) }
  })
  return { question: plain({ number: q.number, prompt: q.prompt, options: q.options, formulas: q.formulas,
    answerType: q.answerType, answerFields: q.answerFields, parts: q.parts, diagrams }), images }
}

export function createHomeworkBridge(page: Page) {
  let session: { handle: string; version: number; q: HomeworkQuestion; attempts: number; fill: boolean; count: number } | null = null
  let running = false
  let last = 'IDLE'
  const valid = (s: NonNullable<typeof session>) => s === session && page.version() === s.version
    && page.current()?.fillContext?.token === s.q.fillContext?.token && page.current()?.id === s.q.id
  async function execute(req: AgentRequest, active: () => boolean): Promise<Reply> {
    if (req.name === 'get_assistant_status') return {
      code: 'OK', source: page.source, busy: running || page.busy(), last, diagnostic: page.diagnostic?.(),
      number: page.current()?.number, pending: !!session && valid(session),
    }
    if (running || page.busy()) return error('BUSY', 'Wait for the current action to finish. Check get_assistant_status.')
    running = true
    const initial = page.version()
    let ownsBusy = false
    try {
      if (req.name !== 'answer_question') {
        session = null
        const info = await page.read(req.index)
        if (!active() || initial !== page.version()) return stale()
        const current = page.current()
        if (!current || !info.count) return error('NO_QUESTION', 'Open the actual question and wait for loading. Retry get_question once.')
        if (req.index && req.index > info.count) return error('BAD_INDEX', 'Choose an index from 1 to ' + info.count)
        session = { handle: crypto.randomUUID(), version: initial, q: plain(current),
          attempts: 0, fill: req.fill ?? page.autoFill(), count: info.count }
        if (req.name === 'get_question' || !info.configured) {
          const code = req.name === 'get_question' ? 'OK' : 'NEEDS_AGENT'
          page.status('MCP 已读取题目，等待 Agent 返回解答。')
          return { code, source: page.source, handle: session.handle, count: info.count, fill: session.fill,
            next: 'Solve using the supplied fields and images. Call answer_question with this handle. Never guess missing data.',
            ...questionData(session.q) }
        }
      } else if (!session || req.handle !== session.handle) return stale()

      const s = session
      if (!s || !valid(s) || !active()) return stale()
      const q = s.q
      const live = () => valid(s) && active()
      const fill = req.fill ?? s.fill
      const repair = (issues: string[], answer?: string): Reply => {
        if (!live()) return stale()
        const exhausted = s.attempts >= 3
        if (exhausted) session = null
        page.status(exhausted ? 'MCP 已停止重试，请手动检查。' : 'MCP 等待 Agent 修正：' + issues.join('；'))
        return { code: exhausted ? 'RETRY_LIMIT' : 'REPAIR', issues, answer, fill, handle: s.handle,
          attemptsLeft: 3 - s.attempts, next: exhausted ? 'Stop. User review required.' : 'Fix the listed issues and call answer_question with all answer fields.',
          ...questionData(q) }
      }
      ownsBusy = true
      page.setBusy(true)
      let result: HomeworkSolveResult
      let retries = 0
      if (req.name === 'answer_question') {
        s.attempts++
        const block = JSON.stringify({ answers: req.answers })
        if (!req.explanation || /\x60{3}answer-fields/i.test(req.explanation) || block.length > 32000) {
          return repair(['Return the explanation separately from the answers array. Limit the array to 32000 characters.'])
        }
        result = { ...parseAnswerFills(req.explanation + '\n```answer-fields\n' + block + '\n```', q), model: 'MCP Agent' }
      } else {
        try {
          page.status('MCP 正在调用内置助手…')
          result = await page.solve(q)
          if (!live()) return stale()
          if (result.fillIssues?.length && !q.parts?.some(p => p.locked)) {
            retries++
            page.status('MCP 检测到答案格式问题，正在反馈给内置助手并重试…')
            result = await page.solve(q, result.fillIssues.join('; '))
          }
        } catch {
          return repair(['Built-in provider unavailable. Solve locally in the requesting agent; do not repeat the provider call.'])
        }
      }
      if (!live()) return stale()
      const issues = result.fillIssues || []
      if (issues.length || !result.answer.trim()) return repair(issues.length ? issues : ['Empty explanation'], result.answer)
      if (q.parts?.some(p => p.locked)) {
        page.present(result, '有未解锁的分段，请先在题目页检查并解锁。')
        session = null
        return { code: 'LOCKED', answer: result.answer, message: 'Review locked parts in the app. No submission or preview performed.' }
      }
      let applied: HomeworkFillResult | undefined
      if (fill && result.fills.length) {
        try { applied = await page.fill(q, result.fills) }
        catch { return repair(['Page rejected fill. Check field types and math input.']) }
        if (!live()) return stale()
        if (applied.skipped && !applied.filled && !applied.message.includes('已有答案')) {
          session = null
          page.status(applied.message)
          return error('REREAD', applied.message + ' Re-read the question before retrying.')
        }
      }
      const message = applied?.message || '解答已显示，未写入题目。'
      page.present(result, message)
      session = null
      return { code: 'OK', answer: result.answer, answers: result.fills, model: result.model,
        retries, applied, message, submitted: false }
    } finally {
      running = false
      if (ownsBusy && initial === page.version()) page.setBusy(false)
    }
  }
  return {
    invalidate() { session = null },
    async run(request: AgentRequest, active: () => boolean) {
      const reply = await execute(request, active).catch(() => error('PAGE_ERROR', 'Read the active problem again.'))
      if (request.name !== 'get_assistant_status' && reply.code !== 'BUSY') last = reply.code
      return reply
    },
  }
}
