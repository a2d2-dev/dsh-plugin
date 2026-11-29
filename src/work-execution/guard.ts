import type { SessionRef } from '../work-types.ts'

/**
 * Structured wait evidence saved by `work_control wait`. In-loop correction
 * steering was removed in issue #376; this type remains the business wait
 * contract and is also re-exported by the Task execution records.
 */
export interface WorkYield {
  reason: 'human' | 'external' | 'executor' | 'internal'
  checkedFacts: string[]
  wakeCondition: string
  executor?: SessionRef
  jobId?: string
}
