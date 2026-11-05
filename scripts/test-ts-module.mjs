import { readFile } from 'node:fs/promises'
import ts from 'typescript'

export async function testModuleUrl(url) {
  const source = await readFile(url, 'utf8')
  let { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 } })
  const imports = [...outputText.matchAll(/from ['"]([.][^'"]+)['"]/g)]
  for (const match of imports) {
    const child = await testModuleUrl(new URL(`${match[1]}.ts`, url))
    outputText = outputText.replace(match[0], `from ${JSON.stringify(child)}`)
  }
  return `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
}
