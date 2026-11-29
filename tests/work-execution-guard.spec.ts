import { join } from 'node:path'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { ExecutionFixtures } from './work-execution-fixture.ts'
import { WorkDao } from '../src/work.ts'
import { installWorkTools } from '../src/work-execution/tools.ts'
import { installWorkProgressTools } from '../src/work-progress-tools.ts'

let fixtures: ExecutionFixtures
const operator = { operator: true }
beforeEach(({ signal }) => { fixtures = new ExecutionFixtures(signal) })
afterEach(() => fixtures.close())
async function setup() {
  const root = await fixtures.root()
  const h = await fixtures.mount(root, 'danger-full-access')
  h.model.uniqueToolIds = true
  installWorkTools(h.ctx, h.app, 'runtime')
  installWorkProgressTools(h.ctx, h.app, 'runtime')
  const resource = { runtimeId: 'runtime', workspaceId: h.workspace.id }
  const project = await h.app.execute({ type: 'project.create', commandId: 'project', name: 'Guard', resource }, operator)
  if (project.status !== 'completed' || !project.project) throw Error('Missing project')
  const task = await h.app.execute({ type: 'task.create', commandId: 'task', projectId: project.project.id, title: 'Authorized task', goal: 'Produce real proof', specification: 'Read dependency and save proof', acceptance: ['Proof file matches dependency'] }, operator)
  if (task.status !== 'completed' || !task.task) throw Error('Missing task')
  const ref = { projectId: project.project.id, taskId: task.task.id }
  await writeFile(join(root, 'dependency.txt'), 'READY-312')
  const start = async () => {
    const result = await h.app.execute({ type: 'task.start', commandId: 'start', ref, expectedVersion: 1, resource, agentId: project.project!.defaultAgentId,
      agentPreset: 'contract', model: { provider: 'contract', model: 'selected' }, permissionPreset: 'danger-full-access' }, operator)
    if (result.status !== 'completed' || !result.execution) throw Error(JSON.stringify(result))
    const agent = h.ctx.agents.get(SessionId(result.execution.session.sessionId))!
    await fixtures.run(() => agent.whenIdle())
    return agent
  }
  return { ...h, ref, root, start }
}
const message = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const admitted = (agent: { session: { snapshotEvents(): readonly SessionEvent[] } }) =>
  agent.session.snapshotEvents().flatMap(event => event.type === 'user/message' ? [event.data.id as string] : [])

it('exposes scheduler-side admission without claiming input or waking the Agent', async () => {
  const h = await setup()
  const agent = await h.start()
  const before = h.model.requests.length
  expect(await h.host.execution.admit!('unmanaged-session')).toBeUndefined()
  expect(await h.host.execution.admit!(agent.id)).toBe(true)
  expect(h.model.requests).toHaveLength(before)
  await h.app.sessionControl({ runtimeId: 'runtime', sessionId: agent.id }, 'pause', 'pause', '明确暂停')
  expect(await h.host.execution.admit!(agent.id)).toBe(false)
  expect(h.model.requests).toHaveLength(before)
  // Admission is read-only even while another writer owns the snapshot lock.
  const file = join(h.app.directory, 'work-v3.json'), lock = `${file}.lock`
  const snapshot = await readFile(file, 'utf8')
  await writeFile(lock, '', { flag: 'wx' })
  try {
    const result = await Promise.race([
      h.host.execution.admit!(agent.id),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('admission waited for the writer lock')), 500)),
    ])
    expect(result).toBe(false)
    expect(await readFile(file, 'utf8')).toBe(snapshot)
  } finally { await rm(lock) }
}, 15000)

it('claims every queued message exactly once with no rejected or blocked turn', async () => {
  const h = await setup()
  const agent = await h.start()
  const automatic = createUserMessage({ content: [{ type: 'text', text: 'Scheduled recheck of the accepted dependency' }], source: { kind: 'schedule' } as never })
  const notice = createUserMessage({ content: [{ type: 'text', text: 'background job bash-44 (bash: old result) finished completed.' }], source: { kind: 'tool-jobs', form: 'notice', summary: 'old result' } })
  const humans = [message('第一问：进度？'), message('第二问：只回答状态')]
  const requests = h.model.requests.length
  agent.inbox.splice('next-turn', 0, 0, [automatic, humans[0]!, notice])
  agent.followup(humans[1]!)
  await fixtures.run(() => agent.whenIdle())
  const delivered = admitted(agent)
  for (const input of [automatic, notice, ...humans]) expect(delivered.filter(id => id === input.id)).toHaveLength(1)
  expect(h.model.requests.length).toBeGreaterThan(requests)
  const endings = agent.session.snapshotEvents().filter(event => event.type === 'turn/end') as readonly { data: { reason?: { kind?: string } } }[]
  expect(endings.some(event => event.data.reason?.kind === 'blocked')).toBe(false)
}, 15000)

it('does not steer a text-only turn or inject business corrections', async () => {
  const h = await setup()
  const agent = await h.start()
  expect(h.model.requests).toHaveLength(1)
  expect(agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.source?.kind === 'a2d2-work-context')).toBe(false)
  const human = message('进度到哪里了？')
  agent.followup(human)
  await fixtures.run(() => agent.whenIdle())
  expect(h.model.requests).toHaveLength(2)
  const events = agent.session.snapshotEvents()
  expect(events.filter(event => event.type === 'turn/start')).toHaveLength(2)
  expect(events.filter(event => event.type === 'user/message' && event.data.id === human.id)).toHaveLength(1)
  expect(events.some(event => event.type === 'user/message' && event.data.source?.kind === 'a2d2-work-context')).toBe(false)
  const result = await h.app.query({ type: 'task.execution', ref: h.ref }, operator)
  expect(result.status === 'completed' && result.execution?.executionGuard).toBeUndefined()
}, 15000)

it('keeps an explicit pause authoritative while still admitting the human explanation', async () => {
  const h = await setup()
  const agent = await h.start()
  expect(await h.app.sessionControl({ runtimeId: 'runtime', sessionId: agent.id }, 'explicit-pause', 'pause', '用户明确暂停')).toMatchObject({ status: 'completed' })
  await fixtures.run(() => h.app.reconcileControls())
  const before = h.model.requests.length
  agent.followup(message('解释一下当前状态'))
  await fixtures.run(() => agent.whenIdle())
  expect(h.model.requests).toHaveLength(before + 1)
  expect(await h.app.query({ type: 'task.execution', ref: h.ref }, operator)).toMatchObject({ execution: { state: 'paused', control: { action: 'pause', status: 'applied' } } })
  expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end' && event.data.reason?.kind === 'blocked')).toHaveLength(0)
}, 15000)

it('rejects unstructured and untracked waits at the tool authority boundary', async () => {
  const h = await setup()
  const agent = await h.start()
  const session = { runtimeId: 'runtime', sessionId: agent.id }
  expect(await h.app.sessionControl(session, 'missing-yield', 'wait', '需要核实内部证据，请等待')).toMatchObject({ status: 'failed', error: { code: 'wait-details-required' } })
  expect(await h.app.sessionControl(session, 'internal', 'wait', '需要读取证据', undefined, { reason: 'internal', checkedFacts: ['还没检查'], wakeCondition: '读资料' })).toMatchObject({ status: 'failed', error: { code: 'wait-actionable' } })
  expect(await h.app.sessionControl(session, 'untracked', 'wait', '等待不存在的子会话', undefined, { reason: 'executor', checkedFacts: ['只登记了派发意图'], wakeCondition: 'child returns', executor: { runtimeId: 'runtime', sessionId: 'missing' } })).toMatchObject({ status: 'failed', error: { code: 'wait-executor-unverified' } })
  expect(await h.app.sessionControl({ runtimeId: 'runtime', sessionId: 'unrelated' }, 'unrelated', 'progress', '不是协调者')).toMatchObject({ status: 'failed', error: { code: 'forbidden' } })
  const result = await h.app.query({ type: 'task.execution', ref: h.ref }, operator)
  expect(result.status === 'completed' && result.execution?.control).toBeUndefined()
}, 15000)

it('honors a structured external wait, then preserves it without an in-loop wake', async () => {
  const h = await setup()
  h.model.nextTool = { name: 'work_control', arguments: { action: 'wait', text: '等待外部审批系统恢复', yield_reason: 'external', checked_facts: ['审批服务返回 unavailable'], wake_condition: '审批服务恢复并可读取审批结论' } }
  const agent = await h.start()
  expect(h.model.requests).toHaveLength(2)
  await fixtures.run(() => h.app.reconcileControls())
  expect(await h.app.query({ type: 'task.execution', ref: h.ref }, operator)).toMatchObject({ execution: { state: 'waiting', control: { action: 'wait', yield: { reason: 'external' } } } })
  const before = h.model.requests.length
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'PR CI completed' }], source: { kind: 'a2d2-github-watch', repo: 'example/repo', pr: 12, form: 'notice', summary: 'CI completed' } }))
  await fixtures.run(() => agent.whenIdle())
  // The notification is native input and is admitted; no in-loop gate rejects it
  // and no admission call starts the turn. Task control remains the human wait.
  expect(h.model.requests).toHaveLength(before + 1)
  expect(await h.app.query({ type: 'task.execution', ref: h.ref }, operator)).toMatchObject({ execution: { state: 'waiting', control: { action: 'wait', yield: { reason: 'external' } } } })
}, 15000)

it('denies business writes from a retired coordinator at the tool boundary', async () => {
  const h = await setup()
  h.model.nextTool = { name: 'read', arguments: { file_path: 'dependency.txt' } }
  const source = await h.start()
  const current = await h.app.query({ type: 'task.execution', ref: h.ref }, operator)
  if (current.status !== 'completed' || !current.execution) throw Error('Missing execution')
  h.host.execution.disarmSource = async () => ({ status: 'none' })
  h.model.nextTool = { name: 'work_continuation_material', arguments: { body: 'Preserve dependency READY-312', decisions: 'Keep original authorization', evidence: 'dependency.txt was read', unfinished: 'Write and verify proof', next: 'Write proof.json' } }
  await h.app.execute({ type: 'task.continue', commandId: 'handoff', ref: h.ref, executionId: current.execution.id, owner: current.execution.owner, epoch: current.execution.epoch }, operator)
  await fixtures.run(() => source.whenIdle())
  await fixtures.run(() => h.app.reconcileControls())
  const result = await h.app.query({ type: 'task.execution', ref: h.ref }, operator)
  if (result.status !== 'completed' || !result.execution) throw Error('Missing successor')
  expect(result.execution.epoch).toBe(2)
  expect(result.execution.retired?.map(old => old.session.sessionId)).toContain(source.id)
  expect(await h.app.sessionControl({ runtimeId: 'runtime', sessionId: source.id }, 'retired-progress', 'progress', 'Late tool write')).toMatchObject({ status: 'failed', error: { code: 'forbidden' } })
  const successor = h.ctx.agents.get(SessionId(result.execution.session.sessionId))!
  await fixtures.run(() => successor.whenIdle())
  const human = message('Explain this historical conversation')
  const requests = h.model.requests.length
  h.model.nextTool = { name: 'work_control', arguments: { action: 'progress', text: 'Forbidden retired update' } }
  source.followup(human)
  await fixtures.run(() => source.whenIdle())
  expect(h.model.requests.length).toBeGreaterThanOrEqual(requests + 1)
  const history = source.session.snapshotEvents()
  expect(history.filter(event => event.type === 'user/message' && event.data.id === human.id)).toHaveLength(1)
  expect(JSON.stringify(history.filter(event => event.type === 'tool/result').at(-1))).toContain('forbidden')
  expect(await h.app.query({ type: 'task.execution', ref: h.ref }, operator)).toMatchObject({ execution: { epoch: 2, session: { sessionId: successor.id }, owner: current.execution.owner } })
}, 15000)

it('does not restore a correction budget for pure bookkeeping turns', async () => {
  const h = await setup()
  let calls = 0
  h.model.selectTool = () => calls++ % 2 === 0 ? { name: 'work_control', arguments: { action: 'progress', text: `只是更新状态 ${calls}` } } : undefined
  const agent = await h.start()
  // Two model steps: one tool call and one final answer. There is no steering round.
  expect(h.model.requests).toHaveLength(2)
  agent.followup(message('到底是什么状态'))
  await fixtures.run(() => agent.whenIdle())
  expect(h.model.requests).toHaveLength(4)
  const result = await h.app.query({ type: 'task.execution', ref: h.ref }, operator)
  expect(result.status === 'completed' && result.execution?.executionGuard).toBeUndefined()
  expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end' && event.data.reason?.kind === 'blocked')).toHaveLength(0)
}, 15000)

it('keeps the Task snapshot unchanged when only read-only admission runs', async () => {
  const h = await setup()
  const agent = await h.start()
  const file = join(h.app.directory, 'work-v3.json')
  const before = await readFile(file, 'utf8')
  const dao = WorkDao.forDirectory(h.app.directory)
  expect(await h.host.execution.admit!(agent.id)).toBe(true)
  expect(await readFile(file, 'utf8')).toBe(before)
  expect((await dao.read()).executions).toHaveLength(1)
}, 15000)
