import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { JSDOM } from 'jsdom'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

async function load(entry) {
  const r = await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', write: false })
  const mod = { exports: {} }
  const { createRequire } = await import('node:module')
  new Function('module', 'exports', 'require', r.outputFiles[0].text)(mod, mod.exports, createRequire(import.meta.url))
  return mod.exports
}
const { createHomeworkBridge } = await load('src/utils/campus-homework.ts')
const { getHomeworkExtractionScript } = await load('src/utils/homework-extraction.ts')
const { getHomeworkAnswerFillScript } = await load('src/utils/homework-answer-fields.ts')
const { serveLocal } = await load('mcp/pipe.ts')
const { dispatch } = await load('mcp/campus.ts')

function fixture() {
  const dom = new JSDOM('<form><div id="problem_body">2+3 = <input name="answer" type="number"></div><button type="submit">Submit</button></form>',
    { url: 'https://example.test/webwork2/course/set/1?token=SECRET', runScripts: 'outside-only' })
  const field = dom.window.document.querySelector('input')
  const state = { version: 0, busy: false, configured: false, submissions: 0, q: null }
  dom.window.document.querySelector('form').onsubmit = e => { e.preventDefault(); state.submissions++ }
  const page = {
    source: 'webwork', version: () => state.version, busy: () => state.busy, current: () => state.q,
    setBusy(busy) { state.busy = busy }, autoFill: () => true, status() {},
    async read() {
      const [q] = await dom.window.eval(getHomeworkExtractionScript('webwork'))
      state.q = JSON.parse(JSON.stringify(q))
      state.q.images = [{ src: 'https://example.test/?t=SECRET', alt: 'test', dataUrl: 'data:image/png;base64,YWJj' }]
      return { count: 1, configured: state.configured }
    },
    async solve() { throw Error('SECRET') },
    fill: (q, fills) => dom.window.eval(getHomeworkAnswerFillScript(q, fills, false)),
    present(result) { state.result = result },
  }
  const bridge = createHomeworkBridge(page)
  return { state, page, field, call: (r, active = () => true) => bridge.run(r, active) }
}
const solve = { name: 'solve_current_question' }
const answer = (handle, value = '5') => ({ name: 'answer_question', handle, explanation: '2+3=5', answers: [{ field: 'answer', values: [value] }] })

test('missing key delegates, excludes credentials, repairs invalid field, fills once without submission', async () => {
  const { call, state, field } = fixture()
  const r = await call(solve)
  assert.equal(r.code, 'NEEDS_AGENT')
  assert.ok(!JSON.stringify(r).includes('SECRET'))
  const bad = await call(answer(r.handle, 'nan'))
  assert.equal(bad.code, 'REPAIR')
  assert.match(bad.issues.join(), /answer/)
  assert.equal(field.value, '')
  assert.equal((await call(answer(r.handle))).code, 'OK')
  assert.equal(field.value, '5')
  assert.equal((await call(answer(r.handle))).code, 'STALE')
  assert.equal(state.submissions, 0)
})
test('a new question or a user edit invalidates old work', async () => {
  const { state, call, field } = fixture()
  const first = await call(solve)
  state.version++
  assert.equal((await call(answer(first.handle))).code, 'STALE')
  const second = await call(solve)
  field.value = '9'
  const result = await call(answer(second.handle))
  assert.equal(field.value, '9')
  assert.equal(result.applied.skipped, 1)
})
test('built-in provider gets validation feedback once, can preview without filling', async () => {
  const { state, page, call, field } = fixture()
  state.configured = true
  const calls = []
  page.solve = async (_, feedback) => {
    calls.push(feedback)
    return { answer: 'five', model: 'mock', fills: answer('').answers, fillIssues: feedback ? [] : ['missing field'] }
  }
  const r = await call({ ...solve, fill: false })
  assert.equal(r.code, 'OK')
  assert.deepEqual(calls, [undefined, 'missing field'])
  assert.equal(field.value, '')
  assert.equal(state.result.answer, 'five')
})
test('provider failures redact secrets and agent repair attempts are bounded', async () => {
  const { state, call } = fixture()
  state.configured = true
  const r = await call(solve)
  assert.equal(r.code, 'REPAIR')
  assert.ok(!JSON.stringify(r).includes('SECRET'))
  for (const code of ['REPAIR', 'REPAIR', 'RETRY_LIMIT', 'STALE']) assert.equal((await call(answer(r.handle, 'bad'))).code, code)
})
test('cancelled solve and overlapping requests do not write answers', async () => {
  const { state, page, call, field } = fixture()
  state.configured = true
  let live = true
  let other
  page.solve = async () => {
    other = await call(solve)
    live = false
    return { answer: '5', model: 'mock', fills: answer('').answers }
  }
  assert.equal((await call(solve, () => live)).code, 'STALE')
  assert.equal(other.code, 'BUSY')
  assert.equal(field.value, '')
})
test('material links and tokens stay private; external and oversized inputs are rejected', async t => {
  const item = { filename: 'lecture.txt', filesize: 5, fileurl: 'https://outside.example/file?token=SECRET' }
  const services = { moodleService: { async courseContents() {
    return [{ name: 'lecture', modules: [{ id: 9, resources: [item], assignmentFiles: [] }] }]
  } } }
  const ac = new AbortController()
  const params = { courseId: 1, moduleId: 9, filename: item.filename }
  const read = () => dispatch(services, 'get_course_material', params, ac.signal)
  assert.ok(!JSON.stringify(await dispatch(services, 'get_course_content', params, ac.signal)).includes('SECRET'))
  t.mock.method(globalThis, 'fetch', async (_, opts) => {
    assert.equal(opts.redirect, 'error')
    return new Response('hello')
  })
  assert.equal((await read()).code, 'UNSUPPORTED_FILE')
  item.fileurl = 'https://moodle.gtiit.edu.cn/moodle/webservice/pluginfile.php/1/test?token=SECRET'
  item.filesize = 15000000
  assert.equal((await read()).code, 'TOO_LARGE')
  assert.equal(fetch.mock.calls.length, 0)
  item.filesize = 5
  assert.equal((await read()).data.text, 'hello')
})
test('locked parts stay on screen and cannot trigger a fill or submit', async () => {
  const { page, state, field, call } = fixture()
  const read = page.read
  page.read = async () => {
    const info = await read()
    state.q.parts = [{ id: 'later', title: 'Later', locked: true }]
    return info
  }
  const q = await call({ name: 'get_question' })
  assert.equal((await call(answer(q.handle))).code, 'LOCKED')
  assert.equal(field.value, '')
  assert.equal(state.submissions, 0)
})

test('real SDK stdio and local transport deliver a question, diagram and repaired answer', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'campus-test-'))
  const { call, field } = fixture()
  const services = { configured: false, homework: (req, signal) => call(req, () => !signal.aborted),
    moodleService: { async getTimeline() { return [{ name: 'assignment', actionUrl: 'SECRET' }] } } }
  const close = serveLocal(dir, (name, a, signal) => dispatch(services, name, a, signal))
  const client = new Client({ name: 'test', version: '1.0' })
  t.after(async () => { await client.close(); close(); await rm(dir, { recursive: true, force: true }) })
  await client.connect(new StdioClientTransport({
    command: process.env.TEST_ELECTRON || process.execPath,
    args: [resolve('dist-electron/campus-mcp.cjs')],
    env: { AA_PROFILE: dir, ELECTRON_RUN_AS_NODE: '1' },
  }))
  const list = (await client.listTools()).tools
  assert.equal(list.length, 22)
  assert.deepEqual(list.filter(t => t.annotations.destructiveHint).map(t => t.name), ['submit_webwork_answer'])
  const invoke = ({ name, ...args }) => client.callTool({ name, arguments: args })
  assert.equal((await invoke({ ...solve, index: 0 })).isError, true)
  assert.equal((await invoke({ name: 'start_webwork_run', setId: 'hw' })).isError, true)
  assert.equal((await invoke({ name: 'start_webwork_run', setId: 'hw', confirmSubmission: false })).isError, true)
  const timeline = await invoke({ name: 'list_assignments' })
  assert.match(timeline.content[0].text, /assignment/)
  assert.ok(!timeline.content[0].text.includes('SECRET'))
  const response = await invoke(solve)
  const item = JSON.parse(response.content[0].text)
  assert.equal(item.code, 'NEEDS_AGENT')
  assert.equal(response.content[1].type, 'image')
  const fixed = await invoke(answer(item.handle))
  assert.equal(JSON.parse(fixed.content[0].text).code, 'OK')
  assert.equal(field.value, '5')
})
