import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

/**
 * Static regression for issue #376.
 *
 * DSH's pre-step claim removes input from the durable inbox. Returning
 * `{ kind: 'reject' }` permanently ends the claimed messages: there is no
 * requeue and no unclaim API. Business admission therefore belongs to the
 * scheduler before delivery, never inside a pre-step or a steering hook.
 *
 * Excluded allowlist:
 * - `src/task-runtime/**` is the legacy, disabled-by-default task runtime. Its
 *   public wake latch removes only a transient self-inserted signal under
 *   maintenance. It is scheduled for removal in Phase 1.
 *
 * Documented in-tree exception:
 * - `src/work-execution/dsh-host.ts` `sealInput` removes its own inert durable
 *   intake marker synchronously under source maintenance, before the marker can
 *   enter a model request. It never removes a claimed user/automatic message.
 */
const EXCLUDED_DIRECTORIES = ['task-runtime']
const ALLOWED_INBOX_MUTATIONS = new Map([
  ['work-execution/dsh-host.ts', 1],
])
const INBOX_MUTATION = /\.inbox\.(?:remove|splice|clear)\s*\(/g

async function sources(directory: string): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRECTORIES.includes(entry.name)) continue
      found.push(...await sources(path))
    } else if (/\.(?:ts|tsx)$/.test(entry.name)) found.push(path)
  }
  return found
}

it('keeps A²D² source free of in-loop inbox writes and pre-step rejection', async () => {
  const root = fileURLToPath(new URL('../src/', import.meta.url))
  const files = await sources(root)
  expect(files.length).toBeGreaterThan(50)
  for (const file of files) {
    const name = relative(root, file).replaceAll('\\', '/')
    const text = await readFile(file, 'utf8')
    const mutations = [...text.matchAll(INBOX_MUTATION)].length
    const budget = ALLOWED_INBOX_MUTATIONS.get(name) ?? 0
    expect(mutations, `${name} must contain no inbox mutation outside the documented allowlist`).toBe(budget)
    if (mutations) {
      // The only allowed write is the maintenance-owned intake seal marker.
      expect(text).toContain("agent.inbox.remove(markerId)")
      expect(text).toContain("kind: 'a2d2-work-input-seal'")
    }
    expect(text, `${name} must not gate native input in a pre-step`).not.toMatch(/['"]agent\/pre-step['"]/)
    expect(text, `${name} must not steer a stopping turn`).not.toMatch(/['"]agent\/turn-stopping['"]/)
    expect(text, `${name} must not reject a pre-step claim`).not.toMatch(/\bkind\s*:\s*['"]reject['"]/)
  }
})

it('exposes scheduler-side admission instead of a pre-step gate in the DSH host', async () => {
  const host = await readFile(fileURLToPath(new URL('../src/work-execution/dsh-host.ts', import.meta.url)), 'utf8')
  expect(host).not.toContain("'agent/pre-step'")
  expect(host).not.toContain('"agent/pre-step"')
  expect(host).not.toContain("'agent/turn-stopping'")
  expect(host).not.toContain('"agent/turn-stopping"')
  expect(host).not.toMatch(/\.steer\s*\(/)
  expect(host).toMatch(/async admit\(sessionId: string, messages\?: readonly/)
})
