import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { testModuleUrl } from './test-ts-module.mjs'
const load = async p => import(await testModuleUrl(new URL(`../${p}.ts`, import.meta.url)))
const {getHomeworkExtractionScript} = await load('src/utils/homework-extraction')
const {getHomeworkAnswerFillScript} = await load('src/utils/homework-answer-fields')
const {getWebworkSubmitScript, getWebworkInspectScript} = await load('src/utils/webwork-page-tools')
const {parseAnswerFills} = await load('electron/services/ai-answer-format')
const {WebworkAutoRunner} = await load('src/utils/webwork-auto-runner')
const output = answers => '## 答案\nSolved.\n```answer-fields\n'+JSON.stringify({answers})+'\n```'
function dom(body) {
 const d=new JSDOM(`<!doctype html><form action="/webwork2/course/set/1"><input name="user" type="hidden" value="student"><div id="problem_body">${body}</div><button name="submitAnswers">Submit</button><p>You have attempted this problem 0 times.</p></form>`,{url:'https://ww.example/webwork2/course/set/1',runScripts:'outside-only'})
 Object.defineProperty(d.window.document,'readyState',{value:'complete'})
 d.window.answerQuills=Object.fromEntries([...d.window.document.querySelectorAll('#problem_body input:not([type])')].map(input=>[input.name,{input,mathField:{latex(v){input.dataset.latex=v}}}]))
 let submissions=0;d.window.document.querySelector('form').addEventListener('submit',e=>{e.preventDefault();submissions++})
 return {d,w:d.window,extract:async()=>(await d.window.eval(getHomeworkExtractionScript('webwork')))[0],fill:(q,f)=>d.window.eval(getHomeworkAnswerFillScript(q,f)),submissions:()=>submissions}
}
for(const mode of ['TF','AB'])test(`${mode} fields before or after numbered statements fill uppercase through math editors`,async()=>{
 const body=mode==='TF'?'Enter a T or an F in each answer space below.<p>'+[1,2,3,4].map(i=>`<input name="ans${i}"><b>${i}.</b> Statement ${i}<br>`).join('')+'</p>':'For each, enter A or B.'+[1,2,3].map(i=>`<p>${i}. Comparing A. f(x) and B. g(x): <input name="ans${i}"> is larger</p>`).join('')
 const f=dom(body)
 try{
  const q=await f.extract();assert.ok(q.answerFields.every(x=>x.kind==='letter'&&x.mathInput))
  const letters=mode==='TF'?['F','T','T','F']:['B','A','A']
  const numbered='## 答案\n'+letters.map((x,i)=>`${i+1}. ${x.toLowerCase()}`).join('\n')+'\n## 检查\nDone.'
  const r=parseAnswerFills(numbered,q);assert.equal(r.fills.length,letters.length)
  assert.equal((await f.fill(q,r.fills)).filled,letters.length)
  assert.deepEqual([...f.w.document.querySelectorAll('#problem_body input')].map(x=>x.value),letters)
  assert.deepEqual([...f.w.document.querySelectorAll('#problem_body input')].map(x=>x.dataset.latex),letters)
  assert.equal(f.submissions(),0)
 }finally{f.w.close()}
})
test('seven graph checkbox groups use their own shuffled values, including explicit none',async()=>{
 const points='ABCDEFG'.split('');const labels=['Absolute maximum','Relative maximum','Absolute minimum','Relative minimum','None of the above']
 const f=dom('<img alt="graph"><p>Select all that apply.</p>'+points.map((p,i)=>`<p>Point ${p}:</p><div>`+labels.map((_,k)=>{const j=(k+i)%5;return `<label><input type="checkbox" name="point${p}" value="v${j}">${labels[j]}</label>`}).join('')+'</div>').join(''))
 try{
  const q=await f.extract();assert.equal(q.answerFields.length,7);assert.deepEqual(Array.from(q.answerFields,x=>x.label),points.map(p=>`Point ${p}`))
  const r=parseAnswerFills(output(points.map((p,i)=>({field:`point${p}`,values:[labels[i%5]]}))),q)
  assert.equal(r.fills.length,7);assert.equal((await f.fill(q,r.fills)).filled,7)
  for(const [i,p] of points.entries())assert.equal(f.w.document.querySelector(`[name=point${p}]:checked`).value,`v${i%5}`)
  assert.equal(f.submissions(),0)
 }finally{f.w.close()}
})
test('one invalid group retains valid mappings but blocks submission and explains the missing point',async()=>{
 const f=dom('<p>Point A:</p><label><input type="checkbox" name="a" value="none">None of the above</label><p>Point B:</p><label><input type="checkbox" name="b" value="max">Absolute maximum</label>')
 try{
  const q=await f.extract();const r=parseAnswerFills(output([{field:'a',values:['none']},{field:'b',values:['not a valid option']}]),q)
  assert.equal(r.fills.length,1);assert.match(r.fillIssues.join(' '),/Point B.*\[b\]/)
  await f.fill(q,r.fills)
  const page=f.w.eval(getWebworkInspectScript());assert.equal(f.w.eval(getWebworkSubmitScript(page,q,r.fills)),false)
  let state,record;await new WebworkAutoRunner({inspect:async()=>page,extract:async()=>[q],solve:async()=>({...r,model:'mock'}),fill:async()=>{throw Error('must not fill')},submit:async()=>{throw Error('must not submit')},next:async()=>false,records:()=>[],save:rs=>{record=rs.at(-1)},update:s=>{state=s},result:()=>{}}).start()
  assert.equal(record.status,'skipped');assert.match(record.message,/Point B.*\[b\]/);assert.equal(state.phase,'complete');assert.equal(f.submissions(),0)
 }finally{f.w.close()}
})
test('ambiguous checkbox labels are rejected rather than guessed',()=>{
 const q={answerFields:[{name:'x',kind:'checkbox',label:'Point X',options:[{value:'1',label:'Same'},{value:'2',label:'Same'}]}]}
 assert.equal(parseAnswerFills(output([{field:'x',values:['Same']}]),q).fills.length,0)
})
