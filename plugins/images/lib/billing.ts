/**
 * Who an image is billed to. The route names what was ASKED for; a runtime can
 * serve it another way (Pi makes a keyless `openai` image with the ChatGPT
 * sign-in), and spend must follow what served it.
 */
import type { RuntimeImageGenerationResult, RuntimeImageProvider } from '@bakin/core/adapters/runtime'

interface ImageRouteRef { provider: string; model: string }

export interface ImageBilling {
  /** `provider/model`. */
  model: string
  lane?: 'metered' | 'subscription'
}

function billedTo(providers: RuntimeImageProvider[], providerId: string, model: string): ImageBilling {
  const lane = providers.find((provider) => provider.id === providerId)?.billingLane
  return { model: `${providerId}/${model}`, ...(lane ? { lane } : {}) }
}

/** Before the call, for the budget gate: a route with no key of its own goes to the runtime provider that stands in for it. */
export function expectedImageBilling(providers: RuntimeImageProvider[], route: ImageRouteRef, routeConfigured: boolean): ImageBilling {
  const standIn = routeConfigured
    ? undefined
    : providers.find((provider) => provider.configured === true && provider.fallbackFor?.includes(route.provider))
  return billedTo(providers, standIn?.id ?? route.provider, standIn?.defaultModel ?? route.model)
}

/** After the call: the provider and model the result names, when the runtime declared that provider; otherwise the route. */
export function servedImageBilling(providers: RuntimeImageProvider[], route: ImageRouteRef, result: RuntimeImageGenerationResult): ImageBilling {
  const served = providers.find((provider) => provider.id === result.provider)
  return billedTo(providers, served?.id ?? route.provider, (served && result.model) ?? route.model)
}
