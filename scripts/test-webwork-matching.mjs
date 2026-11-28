import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { testModuleUrl } from './test-ts-module.mjs'

const load = async path => import(await testModuleUrl(new URL(`../${path}.ts`, import.meta.url)))
const { getHomeworkExtractionScript } = await load('src/utils/homework-extraction')
const { getHomeworkAnswerFillScript } = await load('src/utils/homework-answer-fields')
const { getWebworkInspectScript, getWebworkSubmitScript } = await load('src/utils/webwork-page-tools')
const { parseAnswerFills } = await load('electron/services/ai-answer-format')

function fixture(instruction = 'Match the functions and their derivatives:', splitBank = false, mathEditors = false) {
  const dom = new JSDOM(`<!doctype html><form action="/webwork2/course/set/10">
    <input type="hidden" name="user" value="student">
    <div id="problem_body">${instruction}
      <p>${['f(x)', 'g(x)', 'h(x)', 'k(x)'].map((expression, index) =>
        `<input name="match${index + 1}" size="2">&nbsp;<b>${index + 1}.</b> <span data-latex="${expression}"></span><br>`).join('')}</p>
      <blockquote>${['x^2', 'x^3', 'x+1', 'x-1'].map((expression, index) =>
        splitBank ? `<b>${String.fromCharCode(65 + index)}.</b><div><span data-latex="${expression}"></span></div>`
          : `<br><b>${String.fromCharCode(65 + index)}.</b> <span data-latex="${expression}"></span>`).join('')}</blockquote>
      <p>Enter a formula: <input name="formula"></p>
    </div>
    <button type="submit" name="submitAnswers">Submit Answers</button>
    <p>You have attempted this problem 0 times.</p>
  </form>`, { url: 'https://example.test/webwork2/course/set/10', runScripts: 'outside-only' })
  Object.defineProperty(dom.window.document, 'readyState', { value: 'complete' })
  const editorValues = new Map()
  if (mathEditors) {
    dom.window.answerQuills = Object.fromEntries(Array.from(
      dom.window.document.querySelectorAll('input[name^="match"]'),
      input => [input.name, { input, mathField: { latex(value) { editorValues.set(input.name, value) } } }],
    ))
  }
  let submitted = 0
  dom.window.document.querySelector('form').addEventListener('submit', event => { event.preventDefault(); submitted++ })
  return {
    extract: async () => (await dom.window.eval(getHomeworkExtractionScript('webwork')))[0],
    fill: (question, fills) => dom.window.eval(getHomeworkAnswerFillScript(question, fills)),
    submit: (question, fills) => dom.window.eval(getWebworkSubmitScript(dom.window.eval(getWebworkInspectScript()), question, fills)),
    values: () => Array.from(dom.window.document.querySelectorAll('#problem_body input'), input => input.value),
    submitted: () => submitted,
    editorValues: () => Array.from(editorValues.values()),
    close: () => dom.window.close(),
  }
}

const modelOutput = answers => '解答\n```answer-fields\n' + JSON.stringify({ answers }) + '\n```'
const answers = [
  ...[' d ', 'a', 'C', 'B'].map((letter, index) => ({ field: `match${index + 1}`, values: [letter] })),
  { field: 'formula', values: ['a*x'] },
]

test('recognizes the letter bank, fills each numbered text box in uppercase and preserves formula case', async () => {
  const f = fixture()
  try {
    const q = await f.extract()
    assert.deepEqual(Array.from(q.answerFields, field => field.kind), ['letter', 'letter', 'letter', 'letter', 'text'])
    for (const field of q.answerFields.slice(0, 4)) {
      assert.deepEqual(Array.from(field.options, option => option.value), ['A', 'B', 'C', 'D'])
      assert.match(field.options[0].label, /x\^2/)
    }
    const { fills } = parseAnswerFills(modelOutput(answers), q)
    assert.equal((await f.fill(q, fills)).filled, 5)
    assert.deepEqual(f.values(), ['D', 'A', 'C', 'B', 'a*x'])
    assert.equal(f.submitted(), 0, 'filling alone must not submit')
    assert.equal(f.submit(q, fills.slice(0, 3)), false, 'incomplete matching answers must not submit')
    assert.equal(f.submit(q, fills), true)
    assert.equal(f.submitted(), 1)
  } finally { f.close() }
})

test('rejects a combined sequence, a formula and a letter outside the bank for a matching field', async () => {
  const f = fixture()
  try {
    const q = await f.extract()
    for (const value of ['ABCD', 'x^2', 'E', 'A.', '']) {
      const invalid = [{ field: 'match1', values: [value] }]
      assert.deepEqual(parseAnswerFills(modelOutput(invalid), q).fills, [])
      assert.equal((await f.fill(q, invalid)).filled, 0)
    }
    assert.deepEqual(f.values(), ['', '', '', '', ''])
  } finally { f.close() }
})

test('does not infer letter fields from ordinary numbered free-text questions', async () => {
  const f = fixture('Compute the following derivatives:')
  try {
    const q = await f.extract()
    assert.ok(q.answerFields.every(field => field.kind === 'text'))
  } finally { f.close() }
})

test('recognizes a split label and formula and fills from an explicit numbered answer section', async () => {
  const f = fixture(undefined, true, true)
  try {
    const extracted = await f.extract()
    const q = { ...extracted, answerFields: extracted.answerFields.slice(0, 4) }
    assert.ok(q.answerFields.every(field => field.kind === 'letter' && field.mathInput))
    const response = '## 思路\nCompare expressions.\n## 答案\n1. **d**\n2. A\n3. `C`\n4. B\n## 检查\nDone.'
    const { fills } = parseAnswerFills(response, q)
    assert.equal((await f.fill(q, fills)).filled, 4)
    assert.deepEqual(f.values(), ['D', 'A', 'C', 'B', ''])
    assert.deepEqual(f.editorValues(), ['D', 'A', 'C', 'B'], 'MathQuill and the form receive the same letter')
    assert.equal(f.submitted(), 0)
    for (const invalid of [response.replace('4. B\n', ''), response.replace('4. B', '2. B'), response.replace('4. B', '4. E')]) {
      assert.deepEqual(parseAnswerFills(invalid, q).fills, [])
    }
    assert.deepEqual(parseAnswerFills(response, extracted).fills, [], 'no fallback for a mixed-format question')
  } finally { f.close() }
})

test('structured letter answers do not require LaTeX even when the page attaches a math editor', async () => {
  const f = fixture(undefined, false, true)
  try {
    const q = await f.extract()
    const { fills } = parseAnswerFills(modelOutput(answers), q)
    assert.equal((await f.fill(q, fills)).filled, 5)
    assert.deepEqual(f.editorValues(), ['D', 'A', 'C', 'B'])
    assert.equal(f.submit(q, fills), true)
  } finally { f.close() }
})
