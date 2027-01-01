import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const compiled = await build({ stdin: { contents: ['graded-webwork', 'webwork-page-tools', 'homework-answer-fields', 'homework-extraction']
  .map(name => 'export * from "./src/utils/' + name + '"').join('\n'), resolveDir: process.cwd() },
  bundle: true, write: false, format: 'cjs' })
const mod = { exports: {} }
new Function('module', 'exports', compiled.outputFiles[0].text)(mod, mod.exports)
const { GradedWebwork, getRunSubmitScript, getWebworkInspectScript, getWebworkPreviewScript,
  getWebworkAnswersMatchScript, getHomeworkExtractionScript, getHomeworkAnswerFillScript } = mod.exports

function fixture({ roster = [1], scores = [100], max = 3, previous = {}, feedback = true, part = false, decorate } = {}) {
  let win, number, records = [], attempts, value, unlocked, submitted = 0, previews = 0
  const render = (score, result = false) => {
    const second = !part ? '' : '<div class="section-div" id="second"><div class="accordion-header">B</div>' +
      (unlocked ? '<div class="accordion-body">1+2=<input name="b" type="number"></div>' : '') + '</div>'
    const prompt = '2+3=<input name="a" type="number" value="' + value + '">'
    const first = part ? '<div class="section-div" id="first"><div class="accordion-header">A</div><div class="accordion-body">' +
      prompt + '</div></div>' : prompt
    const left = max === Infinity ? 'unlimited' : max > attempts ? max - attempts : 'no more'
    const html = '<form method="post"><input type="hidden" name="user" value="student"><div id="problem_body">' + first + second +
      '</div><button name="previewAnswers">Preview</button><button name="submitAnswers">Submit</button>' +
      '<div id="score_summary">You have attempted this problem ' + attempts + ' times. ' +
      (result && feedback ? 'You received a score of ' + score + '% for this attempt. ' : '') +
      'Your overall recorded score is ' + score + '%. You have ' + left + ' attempts remaining.</div>' +
      '<div class="grader-message">Review your sum key=SECRET</div></form>'
    win = new JSDOM(html, { url: 'https://ww.test/webwork2/course/S/' + number + '/?key=SECRET', runScripts: 'outside-only' }).window
    decorate?.(win.document, submitted)
    win.document.querySelector('form').onsubmit = e => {
      e.preventDefault()
      value = win.document.querySelector('[name=a]').value
      if (e.submitter.name === 'previewAnswers') { previews++; unlocked = true; render(0); return }
      attempts++
      render(scores[submitted++], true)
    }
  }
  const runScript = async script => {
    const w = win
    if (w.document.readyState === 'loading') await new Promise(resolve => w.addEventListener('load', resolve, { once: true }))
    return JSON.parse(JSON.stringify(await w.eval(script)))
  }
  const api = {
    async navigate({name, problemNumber}) {
      if (name === 'list_webwork_problems') return {code:'OK', page:'set', setId:'S', problems:roster.map(problemNumber => ({problemNumber}))}
      number = problemNumber
      attempts = previous[number] === undefined ? 0 : 1
      value = ''
      render(previous[number] || 0)
      return {code:'OK', page:'problem', setId:'S', problemNumber}
    },
    inspect: () => runScript(getWebworkInspectScript()),
    extract: () => runScript(getHomeworkExtractionScript('webwork')),
    fill: (...args) => runScript(getHomeworkAnswerFillScript(...args)),
    matches: (...args) => runScript(getWebworkAnswersMatchScript(...args)),
    preview: (...args) => runScript(getWebworkPreviewScript(...args)),
    submit: (...args) => runScript(getRunSubmitScript(...args)),
    records: () => records, save: entries => { records = entries },
    show() {}, display() {}, async wait() {},
  }
  const controller = new GradedWebwork(api)
  const call = req => controller.call(req, () => true)
  const start = (args = {}) => call({name:'start_webwork_run', setId:'S', confirmSubmission:true, ...args})
  const send = ({handle,runId}, a = '5', b) => call({name:'submit_webwork_answer', runId, handle, explanation:'addition',
    answers:[{field:'a',values:[a]}, ...(b ? [{field:'b',values:[b]}] : [])]})
  return { call, start, send, api, controller, get doc() { return win.document }, get submitted() { return submitted }, get previews() { return previews } }
}

test('graded set handles partial credit, rejects stale and identical answers and uses the actual roster', async () => {
  const f = fixture({roster:[2,4,8], scores:[50,100,100], previous:{4:100}})
  const q = await f.start()
  assert.equal(q.code,'NEEDS_AGENT')
  const bad = await f.send(q,'4')
  assert.equal(bad.code,'INCORRECT')
  assert.equal(bad.lastGrade.score,50)
  assert.match(bad.feedback[0],/Review your sum/)
  assert.ok(!JSON.stringify(bad).includes('SECRET'))
  assert.deepEqual(bad.previousAnswers[0].values,['4'])
  assert.equal((await f.send(q)).code,'STALE')
  const repair = await f.send(bad,'4')
  assert.equal(repair.code,'REPAIR')
  assert.equal(f.submitted,1)
  const next = await f.send(repair)
  assert.equal(next.problemNumber,8)
  assert.deepEqual(next.correct,[2,4])
  const end = await f.send(next)
  assert.equal(end.code,'COMPLETE')
  assert.deepEqual(end.correct,[2,4,8])
  assert.equal((await f.send(next)).code,'STALE')
  assert.equal(f.submitted,3)
})
test('course attempt limit, exhausted and perfect problems are respected', async () => {
  const f = fixture({roster:[1,2,3,4], previous:{1:75,2:100}, max:1, scores:[0,100]})
  const q = await f.start({maxRetries:3})
  assert.equal(q.problemNumber,3)
  const next = await f.send(q,'2')
  assert.equal(next.problemNumber,4)
  const end = await f.send(next)
  assert.equal(end.code,'INCOMPLETE')
  assert.deepEqual(end.unresolved,[1,3])
  assert.deepEqual(end.correct,[2,4])
  assert.equal(f.submitted,2)
})
test('default retry budget also bounds unlimited attempts', async () => {
  const f = fixture({max:Infinity,scores:[0,0]})
  const r = await f.send(await f.start(),'1')
  assert.equal(r.code,'INCORRECT')
  assert.equal((await f.send(r,'2')).code,'INCOMPLETE')
  assert.equal(f.submitted,2)
})
test('missing attempt grade cannot be replaced by overall score or trigger resubmission', async () => {
  const f = fixture({feedback:false,scores:[40]})
  const q = await f.start()
  assert.equal((await f.send(q)).code,'GRADE_UNKNOWN')
  assert.equal(f.api.records()[0].status,'unknown')
  assert.equal((await f.send(q)).code,'STALE')
  assert.equal((await f.start()).code,'GRADE_UNKNOWN')
  assert.equal(f.submitted,1)
})
test('scope, opt-in, user edits, and explicit stop protect pending work', async () => {
  const f = fixture()
  assert.equal((await f.start({confirmSubmission:false})).code,'NOT_AUTHORIZED')
  assert.equal((await f.start({setId:'other'})).code,'OPEN_SET_FIRST')
  const q = await f.start()
  assert.equal((await f.start()).code,'BUSY')
  assert.equal((await f.call({name:'stop_webwork_run',runId:q.runId})).code,'STOPPED')
  assert.equal((await f.send(q)).code,'STALE')
  const next = await f.start()
  f.doc.querySelector('[name=a]').value = '7'
  assert.equal((await f.send(next)).code,'USER_EDIT')
  assert.equal(f.doc.querySelector('[name=a]').value,'7')
  assert.equal(f.submitted,0)
})
test('concurrent requests cannot bypass a stop before clicking', async () => {
  const f = fixture()
  const q = await f.start()
  const first = f.send(q)
  assert.equal((await f.send(q)).code,'BUSY')
  f.controller.stop()
  assert.equal((await first).code,'STOPPED')
  assert.equal(f.submitted,0)
})
test('locked parts preview without consuming an attempt, then submit together', async () => {
  const f = fixture({part:true})
  const q = await f.start()
  const more = await f.send(q)
  assert.equal(more.code,'NEEDS_AGENT')
  assert.equal(f.previews,1)
  assert.equal(f.submitted,0)
  assert.equal((await f.send(more,'5','3')).code,'COMPLETE')
  assert.equal(f.submitted,1)
})

test('conflicting identity and changed form targets cannot submit', async () => {
  for (const change of [
    doc => { doc.querySelector('[name=user]').value = 'someone_else' },
    doc => { doc.querySelector('form').action = '?effectiveUser=someone_else' },
    doc => { doc.querySelector('[name=submitAnswers]').setAttribute('formaction', 'https://other.test/webwork2/course/S/1') },
  ]) {
    const f = fixture()
    const q = await f.start()
    change(f.doc)
    assert.equal((await f.send(q)).code,'STALE')
    assert.equal(f.submitted,0)
  }
})
test('disabling retries, missing attempt limits and failure to persist intent do not silently spend attempts', async () => {
  const f = fixture({scores:[0]})
  assert.equal((await f.send(await f.start({maxRetries:0}))).code,'INCOMPLETE')
  assert.equal(f.submitted,1)
  const g = fixture()
  const inspect = g.api.inspect
  g.api.inspect = async () => ({...await inspect(), remaining:null, unlimited:false})
  assert.equal((await g.start()).code,'UNKNOWN_LIMIT')
  assert.equal(g.submitted,0)
  const h = fixture()
  h.api.save = () => { throw new Error('storage unavailable') }
  assert.equal((await h.send(await h.start())).code,'PAUSED')
  assert.equal(h.submitted,0)
})

// Use independent response labels and reverse feedback order, as on a real PG page.
function multiple({ scores = [50,75,100], decorate, blank = false } = {}) {
  const posted = [], writes = []
  const f = fixture({scores, decorate(doc, attempt) {
    const root = doc.querySelector('#problem_body')
    const row = posted.at(-1) || {}
    root.innerHTML = ['a','b','c','d'].map(name =>
      '<input type="text" name="' + name + '" value="' + (blank ? '' : row[name] || '') + '">').join('')
    doc.querySelector('form').addEventListener('submit', () => {
      posted.push(Object.fromEntries(Array.from(root.querySelectorAll('input'), x => [x.name, x.value])))
    }, { capture:true })
    if (!attempt) return
    if (decorate) return decorate(doc, root, attempt)
    doc.querySelector('[name=a]').classList.add('correct')
    doc.querySelector('[name=c]').classList.add('correct')
    for (const name of ['d','b']) {
      const status = name === 'b' && attempt >= 2 || attempt === 3 ? 'correct' : name === 'b' ? 'partially-correct' : 'incorrect'
      const btn = doc.createElement('button')
      btn.type = 'button'
      btn.className = 'ww-feedback-btn btn btn-' + status
      btn.dataset.bsCustomClass = 'ww-feedback-popover ' + status
      btn.dataset.answerLabels = JSON.stringify([name])
      btn.dataset.bsContent = '<div class="feedback-message">Check ' + name +
        ' user=SECRET<script>SECRET</script></div><div class="d-none">SECRET</div>'
      root.append(btn)
    }
  }})
  const fill = f.api.fill
  f.api.fill = (q, fills, replace) => {
    writes.push(fills.map(x => x.field))
    return fill(q, fills, replace)
  }
  const send = ({handle,runId}, entries) => f.call({ name:'submit_webwork_answer', runId, handle, explanation:'solution',
    answers:Object.entries(entries).map(([field,v]) => ({field, values:[v]})) })
  const start = async () => send(await f.start({maxRetries:2}), {a:'KEPT_A', b:'wrong1', c:'KEPT_C', d:'wrong2'})
  return { f, posted, writes, start, send }
}

test('only marked failures reach the agent, protected fields survive repeated grading and cannot be overridden', async () => {
  const { f, start, send, posted, writes } = multiple()
  const r = await start()
  assert.equal(r.code,'INCORRECT')
  assert.deepEqual(r.retryFields,['b','d'])
  assert.deepEqual(r.protectedFields,['a','c'])
  assert.deepEqual(r.question.answerFields.map(x => x.name),['b','d'])
  assert.deepEqual(r.previousAnswers.map(x => x.field),['b','d'])
  assert.deepEqual(r.lastGrade.fieldResults.map(x => x.status),['correct','partial','correct','incorrect'])
  assert.match(r.feedback.join(' '),/Check b/)
  assert.doesNotMatch(JSON.stringify(f.controller.status()), /KEPT_|SECRET/)
  const invalid = await send(r,{a:'overwrite',b:'right',d:'new'})
  assert.equal(invalid.code,'REPAIR')
  assert.deepEqual(invalid.retryFields,['b','d'])
  const missing = await send(invalid,{b:'right'})
  assert.equal(missing.code,'REPAIR')
  assert.equal(posted.length,1)
  const again = await send(missing,{d:'new',b:'right'})
  assert.deepEqual(again.retryFields,['d'])
  assert.deepEqual(again.protectedFields,['a','b','c'])
  assert.equal((await send(again,{d:'done'})).code,'COMPLETE')
  assert.deepEqual(writes,[['a','b','c','d'],['b','d'],['d']])
  assert.deepEqual(posted[2],{a:'KEPT_A',b:'right',c:'KEPT_C',d:'done'})
})
test('a blank re-render restores protected values locally without requesting them again', async () => {
  const { start, send, posted } = multiple({scores:[50,100],blank:true})
  const r = await start()
  assert.deepEqual(r.retryFields,['b','d'])
  const end = await send(r,{b:'right',d:'done'})
  assert.equal(end.code,'COMPLETE')
  assert.deepEqual(posted[1],{a:'KEPT_A',b:'right',c:'KEPT_C',d:'done'})
})
test('no automatic resubmission with summary only, ambiguous groups, conflicting or hidden feedback', async () => {
  for (const decorate of [
    () => {},
    (doc,root) => {
      doc.querySelector('[name=a]').className='incorrect'
      root.insertAdjacentHTML('beforeend', '<button class="ww-feedback-btn btn-incorrect" data-answer-labels=\'["a","c"]\'></button>')
    },
    (doc,root) => {
      doc.querySelector('[name=a]').className='correct'
      root.insertAdjacentHTML('beforeend', '<button class="ww-feedback-btn btn-incorrect" data-answer-labels=\'["a"]\'></button>')
    },
    (doc,root) => root.insertAdjacentHTML('beforeend','<button aria-label="Unknown" class="ww-feedback-btn btn-partially-correct" data-answer-labels=\'["b"]\'></button>'),
  ]) {
    const {start,posted} = multiple({decorate})
    const end = await start()
    assert.equal(end.code,'INCOMPLETE')
    assert.equal(end.grades[0].retryBlocked,'NO_IDENTIFIED_ERROR')
    assert.equal(posted.length,1)
  }
})
test('a protected user edit prevents the next submission', async () => {
  const {f,start,send,posted} = multiple()
  const q = await start()
  f.doc.querySelector('[name=a]').value = 'manual'
  assert.equal((await send(q,{b:'right',d:'new'})).code,'USER_EDIT')
  assert.equal(f.doc.querySelector('[name=a]').value,'manual')
  assert.equal(posted.length,1)
})
test('only checked options supply group results, and mixed field types map by name', async () => {
  const {api} = fixture({ decorate(doc) {
    doc.querySelector('#problem_body').innerHTML =
      '<input type="radio" name="pick" class="incorrect"><input type="radio" name="pick" checked class="correct">' +
      '<input type="checkbox" name="boxes" checked class="partially-correct"><input type="checkbox" name="boxes">' +
      '<select name="menu" class="incorrect"><option>foo</option></select>' +
      '<textarea name="memo" class="unknown"></textarea><input type="hidden" name="secret" class="correct">'
  }})
  await api.navigate({problemNumber:1})
  assert.deepEqual((await api.inspect()).fieldResults.map(x => [x.field,x.status]),
    [['pick','correct'],['boxes','partial'],['menu','incorrect'],['memo','unknown']])
})


test('named feedback rows are matched by label, never by order or entered text', async () => {
  const {start} = multiple({ decorate(doc) {
    doc.querySelector('form').insertAdjacentHTML('afterbegin',
      '<table id="answerResults"><tr data-answer-label="d"><td>correct</td><td class="result">Incorrect</td></tr>' +
      '<tr><td class="result">Incorrect</td></tr>' +
      '<tr data-answer-name="a"><td>incorrect</td><td class="result">Correct</td></tr></table>')
  }})
  const r = await start()
  assert.deepEqual(r.retryFields,['d'])
  assert.deepEqual(r.protectedFields,['a','b','c'])
  assert.deepEqual(r.lastGrade.fieldResults.map(f=>f.status),['correct','unknown','unknown','incorrect'])
})
test('a previously correct field is never unlocked by a contradictory later grade', async () => {
  const {start,send,posted} = multiple({decorate(doc,root,attempt) {
    doc.querySelector('[name=a]').className = attempt === 1 ? 'correct' : 'incorrect'
    doc.querySelector('[name=b]').className = attempt === 1 ? 'incorrect' : 'correct'
  }})
  const r = await start()
  assert.deepEqual(r.retryFields,['b'])
  const end = await send(r,{b:'right'})
  assert.equal(end.code,'INCOMPLETE')
  assert.equal(end.grades[1].retryBlocked,'CONFLICTING_GRADE')
  assert.equal(posted.length,2)
})
