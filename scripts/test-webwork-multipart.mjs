import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { testModuleUrl } from './test-ts-module.mjs'

const load = async name => import(await testModuleUrl(new URL(`../src/utils/${name}.ts`, import.meta.url)))
const { getHomeworkExtractionScript } = await load('homework-extraction')
const { getHomeworkAnswerFillScript } = await load('homework-answer-fields')
const { getWebworkInspectScript, getWebworkPreviewScript, getWebworkSubmitScript, getWebworkAnswersMatchScript } = await load('webwork-page-tools')
const { prepareWebworkParts } = await load('webwork-multipart')
const { WebworkAutoRunner } = await load('webwork-auto-runner')

const part = (n, content, locked = false) => `<div class="accordion"><div class="accordion-item section-div"><div class="accordion-header ${locked ? 'cannotopen' : 'canopen'}"><button type="button">Part ${n}: ${n === 1 ? 'Difference quotient' : 'Interpret the limit'}</button></div><div class="accordion-collapse collapse" style="display:none"><div class="accordion-body">${content}</div></div></div></div>`
const first = 'Simplify and evaluate the limit. <input name="AnSwEr0001"><input name="AnSwEr0002">'
const second = 'Select all that apply: ' + ['tangent slope', 'secant slope', 'derivative', 'instantaneous rate', 'average rate', 'function value'].map((label, i) => `<label><input type="checkbox" name="AnSwEr0003" value="${i + 1}">${String.fromCharCode(65 + i)}. ${label}</label>`).join('')
const answer = field => ({ field, values: field === 'AnSwEr0001' ? ['9*h-16'] : field === 'AnSwEr0002' ? ['-16'] : field === 'AnSwEr0004' ? ['yes'] : ['4', '1', '3'] })

function fixture({ unlocked = false, unlocks = true, changedAnswer = false, attemptsChanged = false, missingCheckbox = false, noPreview = false, contextDestroyed = false, numParts = 2, initializeOnExpand = false, cannotExpand = false } = {}) {
  let dom, previews = 0, submissions = 0, solutions = [], records = [], state, stopped = false, expanded = []
  const display = (available, values = {}) => {
    dom?.window.close()
    const third = numParts === 3 ? part(3, available >= 3 ? '<select name="AnSwEr0004"><option value="">select</option><option value="yes">Yes</option></select>' : '', available < 3) : ''
    dom = new JSDOM(`<!doctype html><h1 id="page-title">Problem 14</h1><form action="/webwork2/course/set/14"><input type="hidden" name="user" value="student"><div id="problem_body">${part(1, first)}${part(2, available >= 2 ? initializeOnExpand ? 'Interpretation controls load when opened.' : second : '', available < 2)}${third}</div><button name="previewAnswers">Preview My Answers</button><button name="submitAnswers">Submit Answers</button><div>You have attempted this problem ${attemptsChanged && previews ? 1 : 0} times. You have 4 attempts remaining.</div></form>`, { url: 'https://ww.example/webwork2/course/set/14', runScripts: 'outside-only' })
    for (const [index, section] of [...dom.window.document.querySelectorAll('.section-div')].entries()) {
      section.querySelector('button').addEventListener('click', () => {
        if (section.querySelector('.cannotopen') || cannotExpand && index === 1) return
        expanded.push(index + 1)
        const panel = section.querySelector('.accordion-collapse')
        panel.style.display = 'block'
        panel.classList.add('show')
        section.querySelector('button').setAttribute('aria-expanded', 'true')
        if (initializeOnExpand && index === 1) section.querySelector('.accordion-body').innerHTML = second
      })
    }
    for (const [name, value] of Object.entries(values)) {
      for (const input of dom.window.document.querySelectorAll(`[name="${name}"]`)) {
        if (input.type === 'checkbox') input.checked = value.includes(input.value)
        else input.value = value
      }
    }
    Object.defineProperty(dom.window.document, 'readyState', { value: 'complete' })
    dom.window.document.querySelector('[name=previewAnswers]').addEventListener('click', e => {
      e.preventDefault(); previews++
      const values = Object.fromEntries([...dom.window.document.querySelectorAll('#problem_body input[type=text], #problem_body input:not([type])')].map(input => [input.name, input.value]))
      const checks = [...dom.window.document.querySelectorAll('[name=AnSwEr0003]:checked')].map(input => input.value)
      if (checks.length) values.AnSwEr0003 = checks
      if (changedAnswer) values.AnSwEr0001 = 'manual edit'
      display(unlocks ? Math.min(numParts, previews + 1) : 1, values)
    })
    dom.window.document.querySelector('[name=submitAnswers]').addEventListener('click', e => { e.preventDefault(); submissions++ })
  }
  display(unlocked ? numParts : 1)
  const run = script => dom.window.eval(script)
  const adapter = {
    inspect: async () => run(getWebworkInspectScript()),
    extract: () => run(getHomeworkExtractionScript('webwork')),
    solve: async q => { solutions.push(q); return { answer: `Stage ${solutions.length}`, model: 'mock', fills: q.answerFields.filter(field => !missingCheckbox || field.kind !== 'checkbox').map(field => answer(field.name)) } },
    fill: async (q, fills) => run(getHomeworkAnswerFillScript(q, fills)),
    preview: async (p, q, fills) => {
      if (noPreview) return false
      const clicked = run(getWebworkPreviewScript(p, q, fills))
      if (contextDestroyed) throw new Error('Execution context destroyed')
      return clicked
    },
    matches: async (q, fills) => run(getWebworkAnswersMatchScript(q, fills)),
    update: s => { state = s }, check: () => { if (stopped) throw new Error('Stopped') }, wait: async () => {},
    submit: async (p, q, fills) => {
      assert.equal(records.at(-1).status, 'pending')
      const clicked = run(getWebworkSubmitScript(p, q, fills))
      if (clicked) dom.window.document.querySelector('form').append('You have attempted this problem 1 time. You received a score of 100% for this attempt.')
      // Remove the earlier attempt count, as the real response replaces it.
      if (clicked) dom.window.document.querySelector('form > div:last-of-type').remove()
      return clicked
    },
    next: async () => false, records: () => records, save: value => { records = value }, result: () => {},
  }
  return { adapter, run, question: async () => (await adapter.extract())[0], window: () => dom.window,
    prepare: async () => prepareWebworkParts(await adapter.inspect(), (await adapter.extract())[0], adapter),
    previews: () => previews, submissions: () => submissions, solutions: () => solutions, state: () => state, expanded: () => expanded,
    stop: () => { stopped = true }, close: () => dom.window.close() }
}

test('reads both collapsed parts, their headings and every checkbox option value', async () => {
  const f = fixture({ unlocked: true })
  try {
    const q = await f.question()
    assert.equal(q.parts.length, 2)
    assert.ok(q.parts.every(part => !part.locked))
    assert.ok(q.parts.every(part => !part.collapsed))
    assert.deepEqual(f.expanded(), [1, 2], 'both real accordion buttons must be clicked before reading')
    assert.match(q.prompt, /Part 1: Difference quotient/)
    assert.match(q.prompt, /Part 2: Interpret the limit/)
    assert.match(q.prompt, /AnSwEr0003 value="4"/)
    assert.equal(q.answerFields.length, 3)
    assert.equal(q.answerFields[2].options.length, 6)
    await f.prepare()
    assert.deepEqual([...f.window().document.querySelectorAll('[name=AnSwEr0003]:checked')].map(input => input.value), ['1', '3', '4'])
    assert.equal(f.previews(), 0)
    assert.equal(f.submissions(), 0)
  } finally { f.close() }
})

test('opening Part 2 initializes its checkbox controls before extraction and automatic filling', async () => {
  const f = fixture({ unlocked: true, initializeOnExpand: true })
  try {
    await new WebworkAutoRunner(f.adapter).start()
    assert.deepEqual(f.expanded(), [1, 2])
    assert.equal(f.solutions()[0].answerFields.length, 3)
    assert.equal(f.window().document.querySelectorAll('[name=AnSwEr0003]:checked').length, 3)
    assert.equal(f.previews(), 0, 'an ordinary collapsed part does not need an answer preview')
    assert.equal(f.submissions(), 1)
  } finally { f.close() }
})

test('a part collapsed after reading is opened again before filling, and prevents an early submit', async () => {
  const f = fixture({ unlocked: true })
  try {
    const q = await f.question()
    const panel = f.window().document.querySelectorAll('.accordion-collapse')[1]
    panel.style.display = 'none'; panel.classList.remove('show')
    const fills = q.answerFields.map(field => answer(field.name))
    assert.equal(f.run(getWebworkSubmitScript(await f.adapter.inspect(), q, fills)), false)
    await f.adapter.fill(q, fills)
    assert.deepEqual(f.expanded(), [1, 2, 2])
    assert.equal(panel.style.display, 'block')
    assert.equal(await f.adapter.matches(q, fills), true)
    assert.equal(f.submissions(), 0)
  } finally { f.close() }
})

test('failure to open Part 2 pauses before solving, filling or submitting', async () => {
  const f = fixture({ unlocked: true, cannotExpand: true })
  try {
    await new WebworkAutoRunner(f.adapter).start()
    assert.equal(f.solutions().length, 0)
    assert.equal(f.submissions(), 0)
    assert.equal(f.state().phase, 'paused')
    assert.equal(f.window().document.querySelector('[name=AnSwEr0001]').value, '')
  } finally { f.close() }
})

test('previews locked parts without submitting, reads Part 2 and preserves Part 1', async () => {
  const f = fixture()
  try {
    const q = await f.question()
    assert.equal(q.parts[1].locked, true)
    assert.equal(q.answerFields.length, 2)
    const ready = await f.prepare()
    assert.equal(f.previews(), 1)
    assert.equal(f.submissions(), 0)
    assert.equal(ready.result.fills.length, 3)
    assert.deepEqual(f.solutions().map(q => Array.from(q.answerFields, field => field.name)), [['AnSwEr0001', 'AnSwEr0002'], ['AnSwEr0003']])
    assert.equal(f.window().document.querySelector('[name=AnSwEr0001]').value, '9*h-16')
    assert.equal(f.window().document.querySelectorAll('[name=AnSwEr0003]:checked').length, 3)
  } finally { f.close() }
})

test('continuous mode completes both parts before its only formal submission', async () => {
  const f = fixture()
  try {
    await new WebworkAutoRunner(f.adapter).start()
    assert.equal(f.previews(), 1)
    assert.equal(f.submissions(), 1)
    assert.equal(f.adapter.records()[0].status, 'correct')
    assert.equal(f.state().phase, 'complete')
  } finally { f.close() }
})

test('three sequential parts retain checkbox choices across two previews, then submit once', async () => {
  const f = fixture({ numParts: 3 })
  try {
    await new WebworkAutoRunner(f.adapter).start()
    assert.equal(f.previews(), 2)
    assert.equal(f.submissions(), 1)
    assert.equal(f.solutions().length, 3)
    assert.equal(f.window().document.querySelectorAll('[name=AnSwEr0003]:checked').length, 3)
    assert.equal(f.window().document.querySelector('[name=AnSwEr0004]').value, 'yes')
    assert.equal(f.adapter.records()[0].status, 'correct')
  } finally { f.close() }
})

test('locked part cannot be bypassed by a complete mapping for Part 1 alone', async () => {
  const f = fixture()
  try {
    const q = await f.question(), page = await f.adapter.inspect()
    const fills = q.answerFields.map(field => answer(field.name))
    await f.adapter.fill(q, fills)
    assert.equal(await f.adapter.matches(q, fills), false)
    assert.equal(f.run(getWebworkSubmitScript(page, q, fills)), false)
    assert.equal(f.submissions(), 0)
  } finally { f.close() }
})

test('no unlock, missing checkbox, changed answers, changed attempts and unavailable preview all prevent submission', async () => {
  for (const options of [{ unlocks: false }, { missingCheckbox: true }, { changedAnswer: true }, { attemptsChanged: true }, { noPreview: true }]) {
    const f = fixture(options)
    try {
      await new WebworkAutoRunner(f.adapter).start()
      assert.equal(f.submissions(), 0, JSON.stringify(options))
      assert.equal(f.state().phase, 'paused')
      assert.ok(f.previews() <= 1)
    } finally { f.close() }
  }
})

test('preview navigation context destruction still completes without another preview click', async () => {
  const f = fixture({ contextDestroyed: true })
  try { await f.prepare(); assert.equal(f.previews(), 1); assert.equal(f.submissions(), 0) } finally { f.close() }
})

test('existing Part 1 values are retained while only Part 2 is solved and filled', async () => {
  const f = fixture({ unlocked: true })
  try {
    f.window().document.querySelector('[name=AnSwEr0001]').value = '9*h-16'
    f.window().document.querySelector('[name=AnSwEr0002]').value = '-16'
    const ready = await f.prepare()
    assert.deepEqual(Array.from(f.solutions()[0].answerFields, field => field.name), ['AnSwEr0003'])
    assert.equal(ready.result.fills.length, 3)
    assert.equal(f.submissions(), 0)
  } finally { f.close() }
})

test('stop during solving discards the answer before any fill or preview', async () => {
  const f = fixture()
  try {
    const solve = f.adapter.solve
    f.adapter.solve = async q => { const result = await solve(q); f.stop(); return result }
    await assert.rejects(f.prepare(), /Stopped/)
    assert.equal(f.window().document.querySelector('[name=AnSwEr0001]').value, '')
    assert.equal(f.previews(), 0)
  } finally { f.close() }
})
