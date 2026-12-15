// The core's process-wide state, in one place that every copy of the module code shares.
//
// The package ships an ESM and a CJS build. When an app loads both (its own code imports the
// ESM build while a CommonJS dependency or tool requires the CJS build), each build is a
// separate module instance, so state kept in module scope splits in two: a verifier registered
// through one build is invisible to the other, and each build creates its own services
// singleton (Node's "dual package hazard"). Bundlers can likewise inline a module into several
// outputs. Keeping the state on the global object under a registry symbol makes every copy
// read and write the same objects.
//
// The key carries a version of this state's shape, not the package version: bump it whenever
// the shape of SharedState changes, so an older core loaded next to a newer one never reads a
// shape it does not understand.
import type { PaymentServices } from './factory.js'
import type { CircuitBreaker } from './services/circuit-breaker.js'
import type { InMemoryCircuitBreakerStorage } from './services/in-memory-storage.js'
import type { RoutingEngine } from './services/routing-engine.js'
import type { SignatureVerifier } from './utils/signature-verification.js'

export interface SharedState {
  verifiers: Map<string, SignatureVerifier>
  services: PaymentServices | null
  circuitBreaker: CircuitBreaker | null
  circuitBreakerStorage: InMemoryCircuitBreakerStorage | null
  inMemoryStorage: InMemoryCircuitBreakerStorage | null
  routingEngine: RoutingEngine | null
}

const KEY = Symbol.for('@nehorai/payments/shared-state@1')

export function sharedState(): SharedState {
  const g = globalThis as typeof globalThis & { [KEY]?: SharedState }
  return (g[KEY] ??= {
    verifiers: new Map(),
    services: null,
    circuitBreaker: null,
    circuitBreakerStorage: null,
    inMemoryStorage: null,
    routingEngine: null,
  })
}
