import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { build } from 'esbuild'
const output = await build({entryPoints: ['src/utils/webwork-navigation.ts'], bundle: true, write: false, format: 'esm'})
const { inspectWebwork, navigateWebwork } = await import('data:text/javascript;base64,' + Buffer.from(output.outputFiles[0].text).toString('base64'))
const root = 'https://example.test/webwork2/M101/'
const auth = '?user=Alice&effectiveUser=Alice&key=SECRET'
function page(path, body, query = auth) {
  const d = new JSDOM('<main>' + body + '</main>', {url: root + path + query})
  const w = d.window
  Object.defineProperty(w.document, 'readyState', {value:'complete'})
  let destination
  const location = {href: w.location.href, assign(url) { destination = url }}
  const run = new Function('document','location','getComputedStyle','HTMLInputElement','HTMLSelectElement','return ('+inspectWebwork.toString()+')')(
    w.document, location, w.getComputedStyle.bind(w), w.HTMLInputElement, w.HTMLSelectElement)
  return { run, w, destination: () => destination }
}
const anchor = (path, label) => '<a href="' + root + path + auth + '">' + label + '</a>'
const index = '<table><tr><td>' + anchor('HW%202/', 'Homework 2') + '</td><td>Open, closes on 1/8/27 at 11:59pm</td></tr></table>'
const problem = '<div id="problem_body">2+3<input name="answer"></div>'
const toolbar = '<input type="hidden" name="userName" value="Alice">'
function assignment(name, status, text, kind='default', query=auth) {
  return '<li class="list-group-item" data-set-status="'+status+'" data-set-type="'+kind+'">'+
    '<span class="visually-hidden">Regular Assignment</span><div><div dir="ltr">'+
    '<a class="fw-bold" href="'+root+name+'/'+query+'">'+name.replaceAll('_',' ')+'</a></div>'+
    '<div class="font-sm">'+text+'</div></div><div class="hardcopy">'+anchor('hardcopy/'+name+'/', 'Download')+'</div></li>'
}
const assignments='<div id="set-list-container"><ol>'+
  assignment('Practice_Set_2','open','Open. Due February 15, 2030, 11:59:00 PM CST.')+
  assignment('Practice_Set_1','past-due','Answers available for review.')+
  assignment('Practice_Set_3','not-open','Opens on February 20.')+
  assignment('Exam','open','Open.','test')+'</ol></div>'
test('LTI landing page with no URL identity uses the toolbar, groups regular sets and ignores downloads',()=>{
  const p=page('',toolbar+assignments,'')
  const r=p.run({name:'list_webwork_sets'})
  assert.equal(r.sets.length,3)
  assert.deepEqual(r.openSetIds,['Practice_Set_2'])
  assert.equal(r.sets[0].title,'Practice Set 2')
  assert.equal(r.sets[0].due,'February 15, 2030, 11:59:00 PM CST.')
  assert.equal(r.sets[1].availability,'past-due')
  assert.equal(r.diagnostics.rows,4)
  assert.doesNotMatch(JSON.stringify(r),/Alice|SECRET|example.test/)
  assert.equal(p.run({name:'open_webwork_set',setId:'Practice_Set_3'}).code,'NOT_OPEN')
  assert.equal(p.run({name:'open_webwork_set',setId:'Practice_Set_2'}).code,'NAVIGATING')
  assert.equal(p.destination(),root+'Practice_Set_2/'+auth)
})
test('do not trust a different identity; return diagnostic counts instead of URLs',()=>{
  const p=page('',toolbar.replace('Alice','Bob')+assignments,'')
  const r=p.run({name:'list_webwork_sets'})
  assert.equal(r.sets.length,0)
  assert.equal(r.diagnostics.differentAccount,3)
  assert.match(r.message,/rows exist/)
  assert.equal(p.run({name:'open_webwork_set',setId:'Practice_Set_2'}).code,'NOT_LISTED')
  assert.doesNotMatch(JSON.stringify(r),/Alice|Bob|SECRET/)
})
test('reports missing identities while supporting cookie-only relative links',()=>{
  const p=page('',assignments,'')
  assert.equal(p.run({name:'list_webwork_sets'}).diagnostics.unverifiedAccount,3)
  const q=page('',assignment('Practice_Set_2','open','Open.','default',''),'')
  assert.deepEqual(q.run({name:'list_webwork_sets'}).openSetIds,['Practice_Set_2'])
})
test('lists exact set IDs, status and deadline without copying query data', () => {
  const p = page('', index)
  const r = p.run({name:'list_webwork_sets'})
  assert.equal(r.sets[0].setId,'HW 2')
  assert.equal(r.sets[0].due,'1/8/27 at 11:59pm')
  assert.doesNotMatch(JSON.stringify(r), /SECRET|Alice|example.test/)
  assert.equal(p.run({name:'open_webwork_set',setId:'HW 2'}).code,'NAVIGATING')
  assert.equal(p.destination(),root+'HW%202/'+auth)
})
test('rejects external, cross-course, user-changing, hidden, action and management links', () => {
  const p = page('', '<ul>'+[
    'https://outside.test/webwork2/M101/HW1/',root+'../B/HW1/',root+'HW1/?effectiveUser=Bob',
    root+'HW1/?submitAnswers=1',root+'grades/',root+'instructor/',root+'HW1/?user=Alice&user=Bob',
    root+'HW%2F1/', 'javascript:alert(1)',
  ].map(url=>'<li><a href="'+url+'">bad</a></li>').join('')+'</ul><div hidden>'+anchor('Hidden/','bad')+'</div>')
  assert.deepEqual(p.run({name:'list_webwork_sets'}).sets,[])
  assert.equal(p.run({name:'open_webwork_set',setId:'HW1'}).code,'NOT_LISTED')
  assert.equal(p.destination(),undefined)
})
test('problem list de-duplicates and sorts, respects set ID and never guesses an absent link', () => {
  const p = page('HW1/',anchor('HW1/10/','10')+anchor('HW1/2/','2')+anchor('HW2/1/','x')+anchor('HW1/2/','two'))
  assert.deepEqual(p.run({name:'list_webwork_problems'}).problems.map(x=>x.problemNumber),[2,10])
  assert.equal(p.run({name:'open_webwork_problem',setId:'HW2',problemNumber:2}).code,'STALE')
  assert.equal(p.run({name:'open_webwork_problem',problemNumber:1}).code,'NOT_LISTED')
  assert.equal(p.run({name:'open_webwork_problem',problemNumber:2}).code,'NAVIGATING')
  assert.equal(p.destination(),root+'HW1/2/'+auth)
})
test('next uses only same-set links and protects typed answers and changed pages', () => {
  const p = page('HW1/1/',problem+anchor('HW2/2/','Next Problem')+anchor('HW1/2/','Next Problem'))
  assert.equal(p.run({name:'next_question',currentProblem:2}).code,'STALE')
  const field=p.w.document.querySelector('input')
  field.value='5'
  assert.equal(p.run({name:'next_question'}).code,'UNSAVED_ANSWERS')
  assert.equal(p.destination(),undefined)
  field.value=''
  assert.equal(p.run({name:'next_question'}).code,'NAVIGATING')
  assert.equal(p.destination(),root+'HW1/2/'+auth)
})
test('does not navigate to an arbitrary problem link in question text or auto-submit at end of set', () => {
  const p = page('HW1/2/', '<form><div id="problem_body">'+anchor('HW1/3/','Next Problem')+'</div><button type="submit">Next Problem</button></form>'+anchor('HW2/3/', 'Next Problem'))
  assert.equal(p.run({name:'next_question'}).code,'END_OF_SET')
  assert.equal(p.destination(),undefined)
})
test('can return to index using the existing course breadcrumb; no link means no transition', () => {
  const p=page('HW1/',anchor('','Sets'))
  assert.equal(p.run({name:'list_webwork_sets'}).code,'NOT_INDEX')
  assert.equal(p.run({name:'list_webwork_sets',returnToIndex:true}).code,'NAVIGATING')
  assert.equal(p.destination(),root+auth)
  assert.equal(page('HW1/', '').run({name:'list_webwork_sets',returnToIndex:true}).code,'NOT_LISTED')
})
test('waits for confirmed problem identity and never clicks twice across navigation', async () => {
  const actions = []
  const replies = [{code:'NAVIGATING',setId:'A',problemNumber:2}, {code:'OK',ready:true,setId:'A',problemNumber:1}, {code:'OK',ready:true,setId:'A',problemNumber:2}]
  const view={isConnected:true,async executeJavaScript(script){ actions.push(script);return replies.shift() }}
  const result=await navigateWebwork(view,{name:'next_question'},()=>true)
  assert.equal(result.problemNumber,2)
  assert.equal(actions.filter(s=>s.endsWith('({"name":"next_question"})')).length,1)
  assert.equal((await navigateWebwork(view,{name:'next_question'},()=>false)).code,'STALE')
})
