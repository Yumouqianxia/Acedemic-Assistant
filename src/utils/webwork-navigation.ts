import type { AgentRequest, Reply } from '../../mcp/tools'
import type { HomeworkWebview } from '../types/ai-homework'

// Serialized into the guest using executeJavaScript. Return no href, query or credentials.
// Only follow a visible course link. Never synthesize a destination or click a form.
export function inspectWebwork(req: AgentRequest): Reply {
  const clean = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim().slice(0, 360)
  const fail = (code: string, message: string) => ({ code, message })
  const url = new URL(location.href)
  const split = (u: URL) => {
    const m = u.pathname.match(/^(.*\/webwork2\/[^/]+)\/?(?:\/([^/]+)(?:\/([1-9]\d*))?\/?)?$/i)
    if (!m) return null
    let setId = ''
    try { setId = decodeURIComponent(m[2] || '') } catch { return null }
    if (/[/\\?#\x00-\x1f]/.test(setId) || /^(?:instructor|grades|options|logout|login|hardcopy|gateway_quiz|proctored_gateway_quiz|quiz_mode|feedback|progress|course_admin|achievements|help|user_settings|password|email|stats|scoring|setmaker|library)$/i.test(setId)) return null
    return { root: m[1], setId, number: Number(m[3] || 0) }
  }
  const here = split(url)
  if (document.readyState === 'loading' || url.protocol === 'about:') return fail('LOADING', 'Wait for the activity and retry the list.')
  if (document.querySelector('input[type="password"]')) return fail('LOGIN_REQUIRED', 'Sign in on the desktop page first.')
  if (!here || !/^https?:$/.test(url.protocol)) return fail('NOT_WEBWORK', 'Wait for the LTI redirect or open a WeBWorK activity.')
  const root = document.querySelector('#problem_body, .problem-content')
  const dirty = !!root && Array.from(root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input,textarea,select')).some(field => {
    if (field.disabled) return false
    if (field instanceof HTMLSelectElement) {
      const defaults = Array.from(field.options).filter(o => o.defaultSelected)
      return defaults.length ? Array.from(field.options).some(o => o.selected !== o.defaultSelected) : field.selectedIndex > 0
    }
    if (field instanceof HTMLInputElement) {
      if (['radio','checkbox'].includes(field.type)) return field.checked !== field.defaultChecked
      if (['hidden','button','submit','reset','image'].includes(field.type)) return false
    }
    return field.value !== field.defaultValue
  })
  const page = here.number ? 'problem' : here.setId ? 'set' : 'sets'
  const info = { page, setId: here.setId || undefined, problemNumber: here.number || undefined,
    ready: page !== 'problem' || !!root, dirty }
  if (req.name === 'get_assistant_status') return { code: 'OK', ...info }
  const identity = (key: string) => url.searchParams.get(key)
    || document.querySelector<HTMLInputElement>('input[name="' + key + '"]')?.value
  // An LTI POST or session cookie can leave the landing URL without any user query.
  // WeBWorK publishes its current identity in the sorting toolbar, outside the problem body.
  const toolbarUser = document.querySelector<HTMLInputElement>('input[type="hidden"][name="userName"]')?.value
  const user = identity('user') || toolbarUser
  const account = identity('effectiveUser') || user
  const container = page === 'sets' ? document.querySelector('#set-list-container') : null
  const rows = Array.from(document.querySelectorAll<HTMLElement>('#set-list-container .list-group-item, li[data-set-status], [data-set-type][data-set-status]'))
  const diagnostics = {
    layout: container || rows.length ? 'assignments' : 'classic',
    rows: rows.length, skippedDownload: 0, skippedTest: 0, unverifiedAccount: 0, differentAccount: 0,
    unexpectedParameter: 0, invalidTarget: 0, hidden: 0, noTitle: 0,
  }
  const sets = new Map<string, { link: URL; setId: string; title: string; due: string | null; status: string; availability: string }>()
  const problems = new Map<number, { link: URL; problemNumber: number; label: string; status: string }>()
  let indexLink: URL | undefined
  let next: number | undefined
  for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
    const card = a.closest<HTMLElement>('#set-list-container .list-group-item, [data-set-status]')
    if (a.closest('.hardcopy,.hardcopy-link,[download]')) { if (card) diagnostics.skippedDownload++; continue }
    if (page === 'sets' && (container || rows.length) && !card) continue
    if (card?.dataset.setType === 'test') { diagnostics.skippedTest++; continue }
    if (a.closest('[hidden],[aria-hidden="true"],[aria-disabled="true"],.disabled,#problem_body,.problem-content,.solution,.hint')
      || getComputedStyle(a).display === 'none' || getComputedStyle(a).visibility === 'hidden') {
      if (card) diagnostics.hidden++
      continue
    }
    let link: URL
    try { link = new URL(a.href, url) } catch { continue }
    const path = split(link)
    if (!path || path.root !== here.root || link.origin !== url.origin || link.username || link.password) {
      if (card) diagnostics.invalidTarget++
      continue
    }
    if (['user', 'effectiveUser'].some(key => link.searchParams.getAll(key).some(v => v !== (key === 'user' ? user : account)))) {
      if (user || account) diagnostics.differentAccount++
      else diagnostics.unverifiedAccount++
      continue
    }
    if (Array.from(link.searchParams.keys()).some(k => !/^(user|effectiveUser|key|displayMode|showOldAnswers|showHints|showSolutions|language|courseID|session_key|problemSeed|sourceFilePathOnly|showCorrectAnswers|format|sort|sortdir|ltr|authen_method)$/i.test(k))) {
      diagnostics.unexpectedParameter++
      continue
    }
    const title = clean(a.textContent) || clean(a.getAttribute('aria-label') || a.title)
    const row = card || a.closest('tr,li,.set-row,.problem-row,.card-body')
    const text = card?.querySelector('.font-sm, .set-status, .assignment-status, small')?.textContent
    const status = clean(text || row?.textContent?.replace(title, ' '))
    if (!path.setId) { indexLink = link; continue }
    if (path.number) {
      if (!here.setId || path.setId !== here.setId) continue
      if (path.number > here.number && (/^(?:next(?: problem)?|下一题)\b/i.test(title)
        || /下一题/.test(title) || a.rel === 'next' || /next problem/i.test(a.getAttribute('aria-label') || a.title))) next = path.number
      if (!problems.has(path.number)) problems.set(path.number, { link, problemNumber: path.number, label: title, status })
      continue
    }
    if (page !== 'sets' || !row && !a.closest('main,#content,#main-content,.set-list,.problemSets')) continue
    if (!title) { diagnostics.noTitle++; continue }
    const group = clean(card?.closest('.accordion-item')?.querySelector('.accordion-header')?.textContent)
    const marker = card?.dataset.setStatus || ''
    const hint = group + ' ' + status
    const availability = ['open', 'past-due', 'not-open', 'reduced'].includes(marker) ? marker
      : /past due|closed|available for review/i.test(hint) ? 'past-due'
      : /future assignments|not open|opens on/i.test(hint) ? 'not-open'
      : /reduced scoring/i.test(hint) ? 'reduced'
      : /\bopen\b/i.test(hint) ? 'open' : 'unknown'
    const time = row?.querySelector('time[datetime]')
    const dueCell = row?.querySelector('[data-due-date],.due-date,.dueDate,.set-due-date,[data-label*="Due" i]')
    const human = status.match(/(?:due(?:\s+date)?|closes?|ends?|截止(?:时间)?)\s*(?:on|at|:|：)?\s*([^;|]{3,90})/i)?.[1]
    const due = clean(dueCell?.getAttribute('data-due-date') || dueCell?.textContent || human || time?.getAttribute('datetime')) || null
    if (!sets.has(path.setId) || due) sets.set(path.setId, { link, setId: path.setId, title, due, status, availability })
  }
  const go = (target: URL | undefined, setId: string, problemNumber: number): Reply => {
    if (!target) return fail('NOT_LISTED', 'No matching link on this page. List available sets or problems again.')
    if (dirty) return fail('UNSAVED_ANSWERS', 'Answers have changed. Review the current problem before navigating. Nothing was submitted.')
    if (here.setId === setId && here.number === problemNumber) return { code: 'OK', ...info }
    // location.assign preserves the signed link in the guest without sending it to the host.
    location.assign(target.href)
    return { code: 'NAVIGATING', setId, problemNumber }
  }
  const listProblems = () => ({ code: 'OK', ...info, problems: [...problems.values()]
    .sort((a, b) => a.problemNumber - b.problemNumber)
    .map(({ problemNumber, label, status }) => ({ problemNumber, label, status })), diagnostics })
  if (req.name === 'list_webwork_sets') {
    if (page !== 'sets') return req.returnToIndex ? go(indexLink, '', 0)
      : { ...info, code: 'NOT_INDEX', message: 'Use returnToIndex=true to follow the course index link.' }
    const items = [...sets.values()].map(({ setId, title, due, status, availability }) => ({ setId, title, due, status, availability }))
    const openSetIds = items.filter(s => s.availability === 'open').map(s => s.setId)
    const message = rows.length && !items.length ? 'Assignment rows exist but no eligible links were found. Check diagnostics; do not infer that there is no homework.' : undefined
    return { code: 'OK', ...info, sets: items, openSetIds, diagnostics, message }
  }
  if (req.name === 'open_webwork_set' && req.setId) {
    if (page === 'set' && here.setId === req.setId) return listProblems()
    if (page !== 'sets') return fail('NOT_INDEX', 'Call list_webwork_sets with returnToIndex=true first.')
    const selected = sets.get(req.setId)
    if (selected?.availability === 'not-open') return fail('NOT_OPEN', 'This set is not open yet.')
    return go(selected?.link, req.setId, 0)
  }
  if (!here.setId) return fail('NO_SET', 'Call list_webwork_sets, then open_webwork_set.')
  if (req.setId && req.setId !== here.setId || req.currentProblem && req.currentProblem !== here.number) return fail('STALE', 'Set or problem changed.')
  if (req.name === 'list_webwork_problems') return listProblems()
  if (req.name === 'open_webwork_problem' && req.problemNumber) {
    if (here.number === req.problemNumber) return { code: root ? 'OK' : 'LOADING', ...info }
    return go(problems.get(req.problemNumber)?.link, here.setId, req.problemNumber)
  }
  if (req.name === 'next_question') {
    if (!here.number || !root) return fail('NO_QUESTION', 'Open a specific problem before calling next_question.')
    const n = next || (problems.has(here.number + 1) ? here.number + 1 : 0)
    return n ? go(problems.get(n)?.link, here.setId, n) : fail('END_OF_SET', 'No next problem link is available.')
  }
  return fail('UNSUPPORTED', 'Unknown navigation action.')
}

export async function navigateWebwork(view: HomeworkWebview, req: AgentRequest, active: () => boolean): Promise<Reply> {
  const run = (input: AgentRequest) => view.executeJavaScript('(' + inspectWebwork.toString() + ')(' + JSON.stringify(input) + ')') as Promise<Reply>
  const status: AgentRequest = { name: 'get_assistant_status' }
  const live = () => view.isConnected && active()
  if (!live()) return { code: 'STALE' }
  let result: Reply
  try { result = await run(req) } catch { return { code: 'LOADING', message: 'The page changed. Check status before retrying.' } }
  if (result.code !== 'NAVIGATING') return result
  const read: AgentRequest = result.problemNumber ? status : result.setId ? { name: 'list_webwork_problems' } : { name: 'list_webwork_sets' }
  const until = Date.now() + 15000
  while (Date.now() < until && live()) {
    await new Promise(resolve => setTimeout(resolve, 240))
    if (!live()) break
    try {
      const state = await run(status)
      if (state.code === 'LOGIN_REQUIRED') return state
      if (!state.ready || (state.setId || '') !== result.setId || (state.problemNumber || 0) !== result.problemNumber) continue
      return read === status ? state : await run(read)
    } catch { /* old document replaced, wait for the new DOM */ }
  }
  return live() ? { code: 'LOADING', message: 'Check get_assistant_status before repeating navigation.' } : { code: 'STALE' }
}
