import type { AgentRequest, Reply } from '../../mcp/tools'
import type { HomeworkAnswerFill as Fill, HomeworkFillResult, HomeworkQuestion as Question } from '../types/ai-homework'
import type { WebworkPage as Page, AutoAttemptRecord as RecordEntry } from './webwork-auto-runner'
import type { FieldResult } from './webwork-field-results'
import { questionData } from './campus-homework'
import { parseAnswerFills } from '../../electron/services/ai-answer-format'

type Adapter = {
  navigate: (req: AgentRequest, live: () => boolean) => Promise<Reply>
  inspect: () => Promise<Page | null>
  extract: () => Promise<Question[]>
  fill: (q: Question, fills: Fill[], replace: boolean) => Promise<HomeworkFillResult>
  matches: (q: Question, fills: Fill[]) => Promise<boolean>
  preview: (p: Page, q: Question, fills: Fill[]) => Promise<boolean>
  submit: (p: Page, q: Question, fills: Fill[]) => Promise<boolean>
  records: () => RecordEntry[]
  save: (entries: RecordEntry[]) => void
  show: (message: string, running: boolean, phase: string) => void
  display: (question: Question, explanation: string, fills: Fill[]) => void
  wait?: () => Promise<void>
}
type Grade = { problem: number; attempt: number; score: number; remaining: number | null; feedback: string[]; fieldResults: FieldResult[]; retryBlocked?: string }
type Pending = { page: Page; q: Question; handle: string; stage: number; previous: Fill[]; fixed: Fill[]; failures: number }
type Run = {
  id: string; setId: string; roster: number[]; index: number; retries: number; numberOfRetries: number
  account?: string; scope?: string; correct: number[]; unresolved: number[]; grades: Grade[]
  pending?: Pending; uncertain?: Page; last: Reply; phase: string; stopped: boolean
  tried: Set<string>; inProgress: boolean
}
const issue = (code: string, message: string): Reply => ({ code, message })
const values = (v: string[]) => JSON.stringify([...v].sort())
const signature = (fills: Fill[]) => JSON.stringify(fills.map(f => [f.field, values(f.values.map(v => v.trim()))]).sort())
const unchanged = (a: Page, b: Page) => a.key === b.key && a.account === b.account && a.documentId === b.documentId
  && a.attempts === b.attempts && a.remaining === b.remaining && a.unlimited === b.unlimited
  && a.score === b.score && a.blocked === b.blocked
const hasAttempt = (p: Page) => !p.blocked && p.canSubmit && p.attempts !== null &&
  (p.remaining === null ? !!p.unlimited : p.remaining > 0)

const failed = (result: FieldResult) => result.status === 'incorrect' || result.status === 'partial'
function resultsFor(page: Page, fills: Fill[]): FieldResult[] {
  return fills.map(({field}) => {
    const marked = page.fieldResults?.find(item => item.field === field)
    if (marked) return marked
    // One answer group has an unambiguous grade, unless PG explicitly hid it.
    if (page.attemptScore === 100) return {field, status:'correct'}
    if (fills.length === 1 && page.attemptScore !== null) {
      return {field, status:page.attemptScore === 0 ? 'incorrect' : 'partial'}
    }
    return {field, status:'unknown'}
  })
}

class Halt extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

// A call can consume one handle and send at most one real attempt. The host agent
// solves each returned question. There is no unattended submit timer or hidden queue.
export class GradedWebwork {
  private current?: Run
  constructor(private readonly api: Adapter) {}
  get active() { return !!this.current && !this.current.stopped }
  get busy() { return !!this.current?.inProgress }
  private progress(r: Run, phase: string, message: string) {
    r.phase = phase
    this.api.show(message, !r.stopped, phase)
  }
  private summary(r: Run) {
    return { runId: r.id, setId: r.setId, phase: r.phase, total: r.roster.length,
      problemNumber: r.roster[r.index], correct: [...r.correct], unresolved: [...r.unresolved], grades: [...r.grades] }
  }
  status(): Reply {
    const r = this.current
    if (!r) return { code: 'OK', phase: 'idle' }
    return { ...(r.inProgress ? { code: 'RUNNING', next: 'Poll get_webwork_run. Do not resend.' } : r.last), ...this.summary(r) }
  }
  stop(message = '已停止，已发送的提交无法撤回。') {
    const r = this.current
    if (!r || r.stopped) return
    r.stopped = true
    r.pending = undefined
    r.last = issue(r.uncertain ? 'GRADE_UNKNOWN' : 'STOPPED', r.uncertain ? '提交结果待确认，禁止自动重试。' : message)
    this.progress(r, 'stopped', String(r.last.message))
  }
  private record(page: Page, status: RecordEntry['status'], message: string, score: number | null = null) {
    const kept = this.api.records().filter(e => page.key !== e.key || page.account !== e.account)
    this.api.save([...kept, { key: page.key, scope: page.scope, account: page.account, label: page.label,
      status, score, message, at: new Date().toISOString() }])
  }
  private check(r: Run, live: () => boolean) {
    if (r.stopped || this.current !== r || !live()) throw new Halt('STOPPED', '请求取消或页面已关闭，已停止。')
  }
  private async inspect(r: Run, live: () => boolean): Promise<Page> {
    const p = await this.api.inspect()
    this.check(r, live)
    if (!p || !p.documentId || !p.account || !p.scope || !p.key.startsWith(p.scope)
      || p.key.slice(p.scope.length) !== String(r.roster[r.index])
      || decodeURIComponent(p.scope.split('/').at(-2) || '') !== r.setId
      || (r.scope && (r.scope !== p.scope || r.account !== p.account))) throw new Halt('STALE', '作业集、题号或账号不一致，已停止。')
    r.scope = p.scope
    r.account = p.account
    return p
  }
  private async poll(r: Run, live: () => boolean, before: Page, preview: boolean) {
    for (let i = 0; i < 70; i++) {
      this.check(r, live)
      await (this.api.wait?.() ?? new Promise(resolve => setTimeout(resolve, 420)))
      const p = await this.api.inspect().catch(() => null)
      this.check(r, live)
      if (!p) continue
      if (p.key !== before.key || p.account !== before.account || p.scope !== before.scope) {
        throw new Halt('STALE', '等待结果时页面发生变化。')
      }
      if (p.attempts === null || !p.documentId) continue
      if (preview) {
        if (p.attempts !== before.attempts) throw new Halt('STALE', '预览时提交次数发生变化。')
        if (p.documentId !== before.documentId) return p
      } else if (p.attempts === before.attempts! + 1 && p.attemptScore !== null && p.attemptScore >= 0
        && p.attemptScore <= 100 && p.documentId !== before.documentId && !p.blocked) return p
      else if (p.attempts !== before.attempts && p.attempts !== before.attempts! + 1) break
    }
    throw new Halt('TIMEOUT', '未确认新页面和本次评分，请人工检查。')
  }
  private async ask(r: Run, live: () => boolean, page: Page, previous: Fill[] = [], stage = 0): Promise<Reply> {
    this.progress(r, 'reading', '正在读取第 ' + r.roster[r.index] + ' 题…')
    const questions = await this.api.extract()
    const q = questions[0]
    if (!unchanged(page, await this.inspect(r, live)) || questions.length !== 1 || !q?.answerFields?.length || !q.fillContext) {
      throw new Halt('REREAD', '题目或答案框无法完整识别。')
    }
    if (stage > 0 && previous.some(f => !q.answerFields?.some(field => field.name === f.field && values(field.currentValues) === values(f.values)))) {
      throw new Halt('PREVIEW_CHANGED', '预览后答案发生变化，已停止。')
    }
    const retry = r.numberOfRetries > 0 && !stage
    const lastGrade = r.grades.at(-1)
    const retryFields = retry ? lastGrade!.fieldResults.filter(failed).map(f => f.field) : []
    const fixed = retry ? previous.filter(f => !retryFields.includes(f.field)) : []
    if (retry && (q.parts?.some(p => p.locked) || previous.length !== q.answerFields.length ||
      previous.some(f => !q.answerFields!.some(a => a.name === f.field && (!a.currentValues.length || values(a.currentValues) === values(f.values)))))) {
      throw new Halt('USER_EDIT', '评分后字段或已有答案发生变化，未重试。')
    }
    const data = questionData(q)
    if (retry) {
      data.question.answerFields = q.answerFields.filter(field => retryFields.includes(field.name))
      data.question.options = data.question.answerFields.flatMap(f => f.options.map(o => o.label))
    }
    if (data.images.length < q.images.length) throw new Halt('MISSING_IMAGE', '题目缺图，未自动作答。')
    if (!stage && page.attempts && q.answerFields.every(f => f.currentValues.length)) {
      r.tried.add(signature(q.answerFields.map(f => ({ field: f.name, values: f.currentValues }))))
    }
    const pending = { page, q, previous, fixed, stage, handle: crypto.randomUUID(), failures: 0 }
    r.pending = pending
    this.api.display(q, '', [])
    this.progress(r, 'waiting', '第 ' + r.roster[r.index] + ' 题 · ' + (retry ? '保留 ' + fixed.length + ' 项，仅重解 ' + retryFields.length + ' 个错项。' : '等待 Agent 作答。'))
    return { code: retry ? 'INCORRECT' : 'NEEDS_AGENT', handle: pending.handle, ...data,
      previousAnswers: retry ? previous.filter(f => retryFields.includes(f.field)) : previous,
      ...(retry ? { retryFields, protectedFields: fixed.map(f => f.field) } : {}),
      attempts: page.attempts, remaining: page.remaining, unlimited: page.unlimited, retriesLeft: r.retries - r.numberOfRetries,
      feedback: retry ? lastGrade!.feedback : [], lastGrade,
      next: retry ? 'Re-solve only retryFields using the field feedback. Return exactly those fields. All other answers are retained locally.'
        : 'Solve this problem. Return the listed fields via submit_webwork_answer with the runId and handle. Preserve previous parts. Stop on uncertainty.' }
  }
  private async advance(r: Run, live: () => boolean): Promise<Reply> {
    while (++r.index < r.roster.length) {
      this.check(r, live)
      r.numberOfRetries = 0
      r.tried.clear()
      const n = r.roster[r.index]
      this.progress(r, 'navigating', '正在进入第 ' + n + ' 题…')
      const dest = await this.api.navigate({name:'open_webwork_problem', setId:r.setId, problemNumber:n}, live)
      if (dest.code !== 'OK' || dest.problemNumber !== n || dest.setId !== r.setId) throw new Halt('NAVIGATION_FAILED', '无法确认第 ' + n + ' 题，已暂停。')
      const page = await this.inspect(r, live)
      const prior = this.api.records().find(entry => entry.key === page.key && entry.account === page.account)
      if (page.score === 100 || page.attemptScore === 100) { r.correct.push(n); continue }
      if (prior && ['pending','unknown'].includes(prior.status)) throw new Halt('GRADE_UNKNOWN', '上次提交结果尚未确认，不自动重试。')
      if (page.attempts === null || (page.remaining === null && !page.unlimited && page.canSubmit)) throw new Halt('UNKNOWN_LIMIT', '无法确定提交次数或剩余机会。')
      if (!hasAttempt(page)) { r.unresolved.push(n); continue }
      return this.ask(r, live, page)
    }
    const all = r.correct.length === r.roster.length
    r.stopped = true
    this.progress(r, all ? 'complete' : 'incomplete', '作业集已检查完毕，满分 ' + r.correct.length + '/' + r.roster.length + '。')
    return { code: all ? 'COMPLETE' : 'INCOMPLETE', next: 'Report the grade summary. Do not restart automatically.' }
  }
  private async accept(r: Run, req: AgentRequest, live: () => boolean): Promise<Reply> {
    const t = r.pending!
    const { q, page, previous, fixed, stage } = t
    const repair = (issues: string[]) => {
      if (++t.failures >= 3) throw new Halt('REPAIR_LIMIT', '连续三次答案校验失败，未提交。')
      t.handle = crypto.randomUUID()
      return { ...r.last, code: 'REPAIR', issues, handle: t.handle, next: 'No grade attempt sent. Correct the fields using the new handle.' }
    }
    const requested = q.answerFields!.filter(a => !fixed.some(f => f.field === a.name))
    if (req.answers?.some(a => fixed.some(f => f.field === a.field))) return repair(['Protected answer. Return only retryFields.'])
    const block = JSON.stringify({ answers: req.answers })
    if (!req.explanation?.trim() || /\x60{3}answer-fields/i.test(req.explanation) || block.length > 32000) return repair(['Invalid explanation or oversized answer data.'])
    const parsed = parseAnswerFills(req.explanation + '\n' + '\x60\x60\x60answer-fields\n' + block + '\n\x60\x60\x60', { ...q, answerFields: requested })
    if (parsed.fillIssues.length || !parsed.fills.length || parsed.fills.length !== requested.length) return repair(parsed.fillIssues.length ? parsed.fillIssues : ['Incomplete mapping'])
    const merged = [...fixed, ...parsed.fills]
    const fills = q.answerFields!.map(a => merged.find(f => f.field === a.name)!)
    const locked = q.parts?.filter(p => p.locked) || []
    if (!locked.length && r.tried.has(signature(fills))) return repair(['Previously graded answer. Revise the solution instead of resending it.'])
    const before = await this.inspect(r, live)
    if (r.numberOfRetries && JSON.stringify(before.fieldResults) !== JSON.stringify(page.fieldResults)) {
      throw new Halt('STALE', '作答期间逐项评分发生变化，已停止。')
    }
    if (!unchanged(page, before) || !hasAttempt(before) || before.score === 100 || before.attemptScore === 100) throw new Halt('STALE', '作答时页面或次数变化，未提交。')
    // Replacing values is limited to a confirmed retry from this run. Existing
    // user input and answers retained by a scaffold preview must match exactly.
    const writes = fills.filter(f => {
      const field = q.answerFields!.find(x => x.name === f.field)!
      if (!field.currentValues.length) return true
      if (values(field.currentValues) === values(f.values)) return false
      const old = previous.find(x => x.field === f.field)
      if (stage || !r.numberOfRetries || !old || values(field.currentValues) !== values(old.values)) {
        throw new Halt('USER_EDIT', '存在非本轮填写的答案，已停止。')
      }
      return true
    })
    if (!stage && !locked.length && !writes.length && page.attempts) return repair(['Already attempted. Change the failed answer.'])
    r.pending = undefined
    this.progress(r, 'filling', '正在校验并填入答案…')
    if (writes.length) {
      const applied = await this.api.fill(q, writes, !!r.numberOfRetries && !stage)
      if (applied.skipped || applied.filled !== writes.length) throw new Halt('USER_EDIT', '答案框发生变化，未提交。')
    }
    if (!unchanged(page, await this.inspect(r, live))) throw new Halt('STALE', '页面发生变化。')
    this.api.display(q, parsed.answer, fills)
    if (locked.length) {
      if (stage >= 19) throw new Halt('LOCKED', '分段预览次数过多。')
      this.progress(r, 'previewing', '正在预览，等待解锁后续部分…')
      if (await this.api.preview(page, q, fills).catch(() => null) === false) throw new Halt('LOCKED', '无法预览，未提交。')
      const after = await this.poll(r, live, page, true)
      const reply = await this.ask(r, live, after, fills, stage + 1)
      const stillLocked = r.pending as Pending | undefined
      if (!stillLocked || locked.every(l => stillLocked.q.parts?.some(p => p.id === l.id && p.locked))) throw new Halt('LOCKED', '预览未解锁新的部分。')
      return reply
    }
    if (!await this.api.matches(q, fills)) throw new Halt('USER_EDIT', '回读校验失败，未提交。')
    this.check(r, live)
    if (this.api.records().some(entry => entry.key === page.key && entry.account === page.account &&
      ['pending', 'unknown'].includes(entry.status))) throw new Halt('GRADE_UNKNOWN', '已有待确认的提交，已停止。')
    this.record(page, 'pending', 'MCP 等待本次评分，禁止重复提交。')
    r.uncertain = page
    this.progress(r, 'submitting', '正式提交第 ' + r.roster[r.index] + ' 题…')
    this.check(r, live)
    const sent = await this.api.submit(page, q, fills).catch(() => null)
    if (sent === false) {
      this.record(page, 'skipped', '提交条件已变化，未点击。')
      r.uncertain = undefined
      throw new Halt('STALE', '网页拒绝提交，已停止。')
    }
    this.check(r, live)
    this.progress(r, 'grading', '正在确认本次得分和剩余次数…')
    const graded = await this.poll(r, live, page, false)
    const score = graded.attemptScore!
    const n = r.roster[r.index]
    const fieldResults = resultsFor(graded, fills)
    const errors = fieldResults.filter(failed)
    const feedback = fills.length === 1 ? [...(graded.feedback || [])] : []
    for (const item of errors) feedback.push(item.field + ': ' + item.status + (item.message ? ' — ' + item.message : ''))
    const previouslyCorrect = new Set(r.grades.filter(g => g.problem === n)
      .flatMap(g => g.fieldResults.filter(item => item.status === 'correct').map(item => item.field)))
    const retryBlocked = !errors.length ? 'NO_IDENTIFIED_ERROR'
      : errors.some(item => previouslyCorrect.has(item.field)) ? 'CONFLICTING_GRADE' : undefined
    const detail = score === 100 ? '' : retryBlocked ? '未可靠定位错项，跳过重试。'
      : '需修改 ' + errors.map(item => item.field).join('、') + '。'
    this.record(graded, score === 100 ? 'correct' : 'incorrect', '本次评分 ' + score + '%。' + detail, score)
    r.uncertain = undefined
    r.grades.push({ problem:n, attempt:graded.attempts!, score, remaining:graded.remaining, feedback, fieldResults,
      ...(score < 100 && retryBlocked ? {retryBlocked} : {}) })
    r.tried.add(signature(fills))
    if (score === 100) r.correct.push(n)
    else if (!retryBlocked && r.numberOfRetries < r.retries && hasAttempt(graded) && graded.score !== 100) {
      r.numberOfRetries++
      return this.ask(r, live, graded, fills)
    } else r.unresolved.push(n)
    return this.advance(r, live)
  }
  async call(req: AgentRequest, active: () => boolean): Promise<Reply> {
    if (req.name === 'get_webwork_run') return this.status()
    let r = this.current
    if (req.name === 'stop_webwork_run') {
      if (!r || r.id !== req.runId) return issue('STALE', 'Run ID mismatch.')
      this.stop()
      return { ...r.last, ...this.summary(r) }
    }
    if (r?.inProgress) return issue('BUSY', 'Poll get_webwork_run.')
    const starting = req.name === 'start_webwork_run'
    if (starting) {
      if (this.active) return issue('BUSY', 'A graded run is already active.')
      if (!req.setId || req.confirmSubmission !== true) return issue('NOT_AUTHORIZED', 'Explicit graded submission authorization required.')
      r = { id: crypto.randomUUID(), setId: req.setId, retries: Math.max(0, Math.min(req.maxRetries ?? 1, 3)),
        roster: [], index: -1, numberOfRetries: 0, correct: [], unresolved: [], grades: [], tried: new Set(),
        phase: 'starting', stopped: false, last: { code: 'RUNNING' }, inProgress: false }
      this.current = r
    } else if (req.name !== 'submit_webwork_answer' || !r || r.stopped || !r.pending || r.id !== req.runId || r.pending.handle !== req.handle) {
      return issue('STALE', 'Expired or wrong run/handle. Check get_webwork_run.')
    }
    const run = r
    run.inProgress = true
    const live = () => !run.stopped && active()
    try {
      this.check(run, live)
      if (starting) {
        this.progress(run, 'starting', '正在核对作业集题号…')
        const list = await this.api.navigate({name:'list_webwork_problems'}, live)
        const roster = (list.problems as {problemNumber: number}[] || []).map(item => item.problemNumber)
        if (list.code !== 'OK' || list.page !== 'set' || list.setId !== run.setId || !roster.length || roster.length > 200
          || roster.some((n, i) => !Number.isSafeInteger(n) || n <= 0 || (i && n <= roster[i-1]))) {
          throw new Halt('OPEN_SET_FIRST', '请在指定 WeBWorK 作业集的题号列表页启动。')
        }
        run.roster = roster
        run.last = await this.advance(run, live)
      } else run.last = await this.accept(run, req, live)
    } catch (e) {
      run.stopped = true
      run.pending = undefined
      if (run.uncertain) {
        try { this.record(run.uncertain, 'unknown', '评分未确认，请核对后再操作。') } catch { /* keep durable pending */ }
        run.last = issue('GRADE_UNKNOWN', '未能确认评分，已禁止自动重复提交。')
      } else run.last = e instanceof Halt ? issue(e.code, e.message) : issue('PAUSED', '无法确认作业状态，已停止。')
      this.progress(run, 'paused', String(run.last.message))
    } finally { run.inProgress = false }
    return this.status()
  }
}
