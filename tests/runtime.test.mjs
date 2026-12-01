import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cp, chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { accountKey } from '../settings.mjs'
import { setup } from './support.mjs'
import contract from '../contracts/plugin.json' with { type: 'json' }
import { validateModel } from '../sdk/harness/contracts.mjs'

async function runtime(t) {
  const f = await setup(t), executable = join(f.directory, 'omp')
  await cp(new URL('./fixtures/omp-rpc.mjs', import.meta.url), executable)
  await chmod(executable, 0o700)
  await f.call('save-settings', { executable, defaultModel: 'custom/test', config: {}, models: { providers: {
    custom: { api: 'openai-completions', apiKey: 'private-key', models: [{ id: 'test' }] },
  } } })
  const paths = { runtimeDir: join(f.directory, 'runtime'), workspaceDir: join(f.directory, 'workspace') }
  await mkdir(paths.workspaceDir)
  const events = [], controller = new AbortController(), resources = []
  const run = { identity: { ...f.identity, sessionId: 'session', runId: 'run-1' }, paths, signal: controller.signal,
    mode: 'global', model: { model: 'custom/test' }, mcpServers: {}, lifecycle: { add(fn) { resources.push(fn) } },
    output: { async emit(event) { events.push(event) } },
    attachments: { async read() { return Uint8Array.of(1, 2, 3) }, async resolve() { return { localPath: join(paths.workspaceDir, 'file.txt') } } },
    interactions: { async approve() { return { outcome: 'denied' } }, async clarify() { return { outcome: 'dismissed' } } },
  }
  t.after(async () => { for (const dispose of resources) await dispose() })
  const session = await f.agent.runtime.createSession({ paths })
  const input = { input: [{ type: 'text', text: 'hello' }], history: [], instructions: [], options: {} }
  return { ...f, session, input, run, events, controller }
}

test('native RPC returns streamed events and usage, and resumes a persisted session', async t => {
  const f = await runtime(t)
  validateModel(contract, 'newCheckpoint', await f.session.checkpoint())
  const first = await f.session.run(f.input, f.run)
  assert.deepEqual(first.content, [{ type: 'text', text: 'fixture turn 1; images=0; model=custom/test' }])
  assert.equal(first.usage.inputTokens, 12)
  assert.equal(first.usage.outputTokens, 5)
  assert.equal(f.events.find(event => event.type === 'tool.completed').result.truncated, true)
  validateModel(contract, 'resumableCheckpoint', first.checkpoint)
  validateModel(contract, 'sessionPointer', JSON.parse(await readFile(join(f.run.paths.runtimeDir, 'native-session.json'), 'utf8')))
  const next = await f.agent.runtime.createSession({ paths: f.run.paths, resumeState: first.checkpoint })
  const second = await next.run(f.input, { ...f.run, identity: { ...f.run.identity, runId: 'run-2' } })
  assert.equal(second.content[0].text, 'fixture turn 2; images=0; model=custom/test')
  await assert.rejects(readFile(join(f.run.paths.runtimeDir, 'turns/run-1/models.yml')), { code: 'ENOENT' })
})

test('scoped models and image attachments use the injected binding, then remove temporary credentials', async t => {
  const f = await runtime(t)
  const result = await f.session.run({ ...f.input, input: [...f.input.input, { type: 'image', assetId: 'image', mediaType: 'image/png' }] },
    { ...f.run, mode: 'scoped', model: { model: 'selected', apiMode: 'chat_completions', baseUrl: 'http://studio-proxy/v1', token: 'temporary-token' } })
  assert.equal(result.content[0].text, 'fixture turn 1; images=1; model=studio/selected')
  await assert.rejects(readFile(join(f.run.paths.runtimeDir, 'turns/run-1/models.yml')), { code: 'ENOENT' })
})

test('cancelling a live turn closes the process and clears its temporary configuration', { timeout: 10000 }, async t => {
  const f = await runtime(t)
  let started
  const ready = new Promise(resolve => { started = resolve })
  f.run.output.emit = async event => { if (event.type === 'text.delta') started() }
  const running = f.session.run({ ...f.input, input: [{ type: 'text', text: 'hold' }] }, f.run)
  const rejected = assert.rejects(running, /Stopped by test/)
  await ready
  f.controller.abort(new Error('Stopped by test'))
  await rejected
  await assert.rejects(readFile(join(f.run.paths.runtimeDir, 'turns/run-1/models.yml')), { code: 'ENOENT' })
})

test('checkpoints cannot point outside the assigned runtime directory', async t => {
  const f = await runtime(t)
  for (const sessionFile of ['../other/session.jsonl', '/tmp/other-session.jsonl']) {
    await assert.rejects(f.agent.runtime.createSession({ paths: f.run.paths, resumeState: { schemaVersion: 1, data: { sessionFile } } }), /Invalid OMP session checkpoint/)
  }
})

test('each resumed turn applies current skill/MCP settings and removes temporary resource snapshots', async t => {
  const f = await runtime(t)
  const skill = { name: 'review', description: 'Review code', content: 'Read the diff.', enabled: true }
  await f.call('save-skill', skill)
  await f.call('save-mcp', { name: 'local', enabled: true, config: { command: 'node', env: { KEY: 'saved' } } })
  const input = { ...f.input, input: [{ type: 'text', text: 'inspect-resources' }] }
  const result = await f.session.run(input, f.run)
  const snapshot = JSON.parse(result.content[0].text)
  assert.equal(snapshot.noSkills, false)
  assert.deepEqual(snapshot.skills, ['review'])
  assert.equal(snapshot.mcp.local.env.KEY, 'saved')
  await assert.rejects(readFile(join(f.run.paths.runtimeDir, 'turns/run-1/skills/review/SKILL.md')), { code: 'ENOENT' })
  await f.call('save-skill', { ...skill, enabled: false })
  await f.call('remove-mcp', { name: 'local' })
  const next = await f.session.run(input, { ...f.run, identity: { ...f.run.identity, runId: 'run-2' } })
  assert.deepEqual(JSON.parse(next.content[0].text).skills, [])
  assert.deepEqual(JSON.parse(next.content[0].text).mcp, {})
})

test('login, quotas and Global turns share one identity store while Scoped stays isolated', async t => {
  const f = await runtime(t), management = f.agent.management
  const directory = join(f.directory, 'accounts', accountKey(f.identity), 'agent')
  const before = await management.getAccount(f.run)
  assert.equal(before.signedIn, false)
  assert.ok(before.terminalCommand.includes(directory))
  await writeFile(join(directory, 'agent.db'), 'fixture credentials')
  assert.equal((await management.getAccount(f.run)).signedIn, true)
  const quota = await management.getQuota(f.run)
  assert.equal(quota.windows[0].usedPercent, 40)
  assert.match(quota.windows[0].label, /owner@example.test/)
  const input = { ...f.input, input: [{ type: 'text', text: 'inspect-account' }] }
  assert.equal((await f.session.run(input, f.run)).content[0].text, 'private login')
  const scoped = { ...f.run, mode: 'scoped', model: { model: 'gateway', apiMode: 'chat_completions', token: 'lease', baseUrl: 'http://127.0.0.1' } }
  assert.equal((await f.session.run(input, scoped)).content[0].text, 'isolated turn')
  for (const file of ['models.yml', 'config.yml', 'mcp.json']) await assert.rejects(readFile(join(directory, file)), { code: 'ENOENT' })
  await assert.rejects(management.getQuota({ ...f.run, identity: { ...f.identity, profile: 'other' } }))
})

test('ask turns load the approval extension and pass its exact operation to the host', async t => {
  const f = await runtime(t), requests = []
  for (const outcome of ['denied', 'approved']) {
    const result = await f.session.run({ ...f.input, input: [{ type: 'text', text: 'approve-write' }] },
      { ...f.run, permissionMode: 'ask', interactions: { ...f.run.interactions, async approve(request) { requests.push(request); return { outcome } } } })
    assert.equal(result.content[0].text, outcome)
  }
  assert.match(requests[0].scopeKey, /^[a-f0-9]{64}$/)
  assert.deepEqual(requests[0], requests[1])
})
