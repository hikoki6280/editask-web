import {
  DEFAULT_TASK_ESTIMATE_MINUTES,
  formatEstimateMinutes,
  formatJstCompletionTime,
  parseTaskLine,
  remainingTaskEstimateMinutes,
  taskAttributeTokens,
  withTaskTimePrefix,
} from './editaskText'
import { isSeparatorLine } from './separatorLine'
import { serializeDraftTaskLine, splitTaskAttributes } from './taskAttributes'

type ForecastTask = {
  name: string
  completion: string
  duration: string
  usesDefaultEstimate: boolean
}

export type SelectedWorkForecast = {
  tasks: ForecastTask[]
  totalMinutes: number
  completion: string
}

export function buildSelectedWorkForecast(
  rows: readonly { body: string; attributes: readonly string[]; timePrefix?: string }[],
  now = new Date(),
): SelectedWorkForecast {
  const tasks: ForecastTask[] = []
  let totalMinutes = 0

  for (const { body, attributes, timePrefix } of rows) {
    if (isSeparatorLine(body)) continue
    const line = serializeDraftTaskLine(withTaskTimePrefix(body, timePrefix), attributes)
    const task = parseTaskLine(line)
    if (!task.date || task.end) continue
    const name = parseTaskLine(splitTaskAttributes(line).body).desc
    if (!name) continue

    const estimate = task.attrs.estimateMinutes
    const remaining = remainingTaskEstimateMinutes(task, now)
    const invalidEstimate = estimate === undefined && ('estimateMinutes' in task.attrs ||
      taskAttributeTokens(body).some((token) => token.name === 'm' && !token.escapes))
    const usesDefaultEstimate = estimate === undefined && !invalidEstimate
    const minutes = invalidEstimate ? 0 : Math.max(0, remaining ?? estimate ?? DEFAULT_TASK_ESTIMATE_MINUTES)
    totalMinutes += minutes
    const duration = invalidEstimate ? '見積もり無効'
      : remaining !== undefined && remaining < 0 ? '見込み超過'
      : remaining !== undefined ? `残り${formatEstimateMinutes(minutes)}`
      : formatEstimateMinutes(minutes)
    tasks.push({ name, completion: formatJstCompletionTime(totalMinutes, now), duration, usesDefaultEstimate })
  }

  return { tasks, totalMinutes, completion: formatJstCompletionTime(totalMinutes, now) }
}
