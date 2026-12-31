import { ARRANGEMENT_PLANNER_RULES } from '../../domain/arrangement-planner-prompts'
import { isPiNativeSystemPrompt, translatePiNativeSystemPrompt } from './pi-native-system-prompt'

export function transformArrangementPlannerSystemPrompt(prompt: string): string {
  if (prompt.includes(ARRANGEMENT_PLANNER_RULES) || !isPiNativeSystemPrompt(prompt)) return prompt
  return `${translatePiNativeSystemPrompt(prompt)}\n\n${ARRANGEMENT_PLANNER_RULES}`
}
