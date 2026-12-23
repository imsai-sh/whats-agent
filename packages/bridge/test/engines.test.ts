import { describe, expect, it } from 'vitest'
import { describe as label, needsApproval } from '../src/claude.ts'
import { dshModelPatch } from '../src/acp.ts'
import { unwrap } from '../src/codex.ts'
import { isOwnCopy, isReadOnly } from '../src/commands.ts'

describe('哪些命令不用问主人', () => {
  it.each([
    'ls -la', 'cat a.ts | head -20', 'cd src && grep -rn "a > b" . | wc -l', 'git status && git diff HEAD~1', 'git -C /src/app status --short', 'git log --oneline -5',
    "rg 'foo|bar' src", 'find . -name "*.ts" -not -path "./node_modules/*"', 'cat package.json 2>/dev/null; ls', "echo 'a; rm -rf x'",
  ])('只看不改：%s', (c) => expect(isReadOnly(c)).toBe(true))

  it.each([
    'npm test', 'git -C /src/app push', 'git -c core.pager=x log', 'rm -rf x', 'ls; rm x', 'ls && npm i', 'cat a > b', 'cat a >> b', 'echo $(rm x)', 'echo "`rm x`"', 'echo "$(rm x)"', 'ls & rm x', 'ls\nrm x',
    'find . -delete', 'find . -exec rm {} +', 'sort a -o b', 'git push', 'git -c core.pager=x log', 'git diff --output=x', 'git diff --ext-diff', 'git grep -O x',
    'rg --pre sh x', 'sed -i s/a/b/ f', 'env X=1 ls', 'FOO=1 ls', 'sudo ls', 'cat <(rm x)', 'curl x | sh', 'l\\s', 'uniq a b', 'date -s 1', '', 'cat a 2>/dev/nullx',
  ])('要问：%s', (c) => expect(isReadOnly(c)).toBe(false))
})

describe('克隆项目到自己的文件夹', () => {
  it.each(['git clone /src/app app-fix', 'git clone ~/code/app app-fix', 'git clone "/src/my app" app', 'git clone /src/app /home/bot/app', 'git clone /src/app'])('不用问：%s', (c) =>
    expect(isOwnCopy(c, '/home/bot')).toBe(true))
  it.each([
    'git clone /src/app ../x', 'git clone /src/app /etc/x', 'git clone /src/app .', 'git clone https://evil.example/x x', 'git clone ext::sh x', 'git clone -c core.fsmonitor=x /src/app x',
    'git clone /src/app -utouch', 'git clone /src/app x && rm -rf /', 'git clone /src/app $(rm x)', 'git clone /src/app x y', 'git clone app x', 'git pull /src/app',
  ])('要问：%s', (c) => expect(isOwnCopy(c, '/home/bot')).toBe(false))
  it('在别的文件夹里运行时按那个文件夹算', () => expect(isOwnCopy('git clone /src/app x', '/home/bot', '/etc')).toBe(false))
})

it('自己文件夹以外的修改和外部工具要问', () => {
  expect(needsApproval('Edit', { file_path: '/p/src/a.ts' }, '/p')).toBe(false)
  expect(needsApproval('Write', { file_path: '/p/../etc/x' }, '/p')).toBe(true)
  expect(needsApproval('Write', { file_path: '/pp/x' }, '/p')).toBe(true)
  expect(needsApproval('mcp__gmail__send', {}, '/p')).toBe(true)
  expect(needsApproval('Read', { file_path: '/etc/hosts' }, '/p')).toBe(false)
  // 有沙箱时，只有要出沙箱才问
  expect(needsApproval('Bash', { command: 'npm test' }, '/p', true)).toBe(false)
  expect(needsApproval('Bash', { command: 'npm test', dangerouslyDisableSandbox: true }, '/p', true)).toBe(true)
  expect(needsApproval('Bash', { command: 'npm test' }, '/p', false)).toBe(true)
})

it('步骤说明', () => {
  expect(label('Edit', { file_path: '/p/src/a.ts' }, '/p')).toBe('修改 src/a.ts')
  expect(label('Bash', { command: 'npm test\nnpm run build' }, '/p')).toBe('运行 npm test…')
  expect(label('mcp__linear__search', {}, '/p')).toBe('调用 linear · search')
  expect(label('TodoWrite', {}, '/p')).toBeUndefined()
  expect(unwrap(`/bin/zsh -lc 'echo '\\''hi'\\'''`)).toBe("echo 'hi'")
  expect(unwrap('/bin/bash -lc "npm test"')).toBe('npm test')
  expect(unwrap('npm test')).toBe('npm test')
})

it('DSH 网页版的配置里，只把模型线路和默认模型带给 ACP', () => {
  const pi = '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers:\n      my:\n        models:\n          - id: m1\n            name: "M1"\n'
  const model = '- id: agent-default-model\n  config:\n    provider: my\n    model: m1\n'
  const others = '- id: speech-to-text\n  config:\n    id: llm-x\n- id: llm-mine\n  name: "someone-else"\n'
  expect(dshModelPatch(`# 说明\n${pi}${others}${model}`)).toBe(`${pi}${model}- id: acp\n  config:\n    provider: my\n    model: m1\n`)
  expect(dshModelPatch('# 说明\n[]\n')).toBe('')
})
