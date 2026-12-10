import type { Config } from '../../config.js'
import type { Logger } from '../../logger.js'
import type { RouterOutput } from '../domain/types.js'
import { LlmRouterModel } from './llm-model.js'
import { RuleBasedRouterModel, type RouterDecisionContext, type RouterModel } from './model.js'

/** Router wrapper that falls back to a deterministic model if the primary LLM call fails. */
export class FallbackRouterModel implements RouterModel {
  readonly name: string

  constructor(
    private readonly primary: RouterModel,
    private readonly fallback: RouterModel,
    private readonly log?: Logger,
  ) {
    this.name = primary.name
  }

  async decide(context: RouterDecisionContext): Promise<RouterOutput> {
    try {
      return await this.primary.decide(context)
    } catch (error) {
      this.log?.warn(
        { err: error, primary: this.primary.name, fallback: this.fallback.name },
        'router primary failed; falling back to rule-based router',
      )
      return await this.fallback.decide(context)
    }
  }
}

/** Build the configured Router model; LLM mode fails fast without a key. */
export function routerModelFromConfig(config: Config, log?: Logger): RouterModel {
  if (config.CORE_ROUTER !== 'llm') return new RuleBasedRouterModel()
  if (config.LLM_API_KEY === undefined || config.LLM_API_KEY.length === 0) {
    throw new Error('LLM_API_KEY is required when CORE_ROUTER=llm')
  }
  const llm = new LlmRouterModel({
    baseUrl: config.LLM_BASE_URL,
    apiKey: config.LLM_API_KEY,
    model: config.LLM_MODEL,
    temperature: 0.1,
    inputCostPer1M: config.LLM_INPUT_COST_PER_1M,
    outputCostPer1M: config.LLM_OUTPUT_COST_PER_1M,
  })
  return new FallbackRouterModel(llm, new RuleBasedRouterModel(), log)
}
