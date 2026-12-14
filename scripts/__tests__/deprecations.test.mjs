// Guards the compatibility path: exports that no app uses must carry a JSDoc
// `@deprecated` in the BUILT declaration files (what consumers see), and the
// exports apps still use must not. Runs after `pnpm -r build`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

// tsup hoists shared declarations into hashed chunk files, so the declaration
// is looked up across every dist/**/*.d.ts of the package.
const DEPRECATED = [
  { pkg: 'payments', symbols: [
    'PaymentOrchestrator', 'createPaymentOrchestrator',
    'RoutingEngine', 'getRoutingEngine', 'createRoutingEngine', 'resetRoutingEngine',
    'CircuitBreaker', 'getCircuitBreaker', 'createCircuitBreaker', 'resetCircuitBreaker',
  ], props: [
    { container: 'PaymentServices', name: 'orchestrator' },
    { container: 'PaymentServices', name: 'routingEngine' },
    { container: 'PaymentServices', name: 'circuitBreaker' },
    { container: 'PaymentServicesConfig', name: 'circuitBreaker' },
    { container: 'PaymentServicesConfig', name: 'circuitBreakerStorage' },
  ] },
  { pkg: 'payments-nextjs', symbols: [
    'createWebhookRouteHandler', 'createTokenWebhookRouteHandler', 'createIntentsRouteHandler',
    'createConfirmRouteHandler', 'createCaptureRouteHandler', 'createVoidRouteHandler',
    'createMethodsRouteHandler', 'createTransactionsRouteHandler', 'createProvidersRouteHandler',
    'createHealthRouteHandler', 'createCapturePaymentAction', 'createInitiatePaymentAction',
  ] },
  { pkg: 'payments-il', symbols: [
    'isIsraeliCard', 'getCardIssuer', 'getOptimalProvider', 'getFallbackProviders',
    'getProviderFeePercent', 'ISRAELI_BIN_RANGES',
  ] },
  { pkg: 'payments-stripe', symbols: ['addStripeProvider'] },
  { pkg: 'payments-drizzle', symbols: [
    'paymentTransactions', 'paymentMethods', 'paymentWebhookEvents', 'paymentAuditLog', 'providerHealth',
    'DrizzleTransactionRepository', 'DrizzlePaymentMethodRepository', 'DrizzleWebhookEventRepository',
    'DrizzleAuditLogRepository', 'DrizzleProviderHealthRepository', 'createDrizzleRepositories',
    'DrizzleCircuitBreakerStorage', 'createDrizzleCircuitBreakerStorage',
  ] },
]

// Still consumed by an app: must stay un-deprecated so the list cannot over-reach.
const KEPT = [
  { pkg: 'payments', symbols: ['createPaymentServices'], props: [{ container: 'PaymentServicesConfig', name: 'routingRules' }] },
  { pkg: 'payments-drizzle', symbols: ['createDrizzlePaymentServices'] },
  { pkg: 'payments-il', symbols: ['ISRAELI_ROUTING_RULES', 'HypProvider', 'CardcomProvider'] },
  { pkg: 'payments-stripe', symbols: ['StripeProvider', 'StripeWebhookHandler'] },
]

function dtsFiles(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...dtsFiles(p))
    else if (name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

const cache = new Map()
function load(pkg) {
  if (!cache.has(pkg)) {
    const dist = join(root, 'packages', pkg, 'dist')
    assert.ok(existsSync(dist), `packages/${pkg}/dist is missing: run \`pnpm -r build\` before \`pnpm test:scripts\``)
    cache.set(pkg, dtsFiles(dist).map((f) => ({ file: relative(root, f), lines: readFileSync(f, 'utf8').split(/\r?\n/) })))
  }
  return cache.get(pkg)
}

// The JSDoc block directly above line `i`, or '' when there is none.
function docAbove(lines, i) {
  let j = i - 1
  while (j >= 0 && lines[j].trim() === '') j--
  if (j < 0 || !lines[j].trim().endsWith('*/')) return ''
  let k = j
  while (k > 0 && !lines[k].includes('/**')) k--
  return lines.slice(k, j + 1).join('\n')
}

function declarations(pkg, symbol) {
  const re = new RegExp(`^(export )?declare (abstract )?(class|function|const) ${symbol}\\b`)
  const found = []
  for (const { file, lines } of load(pkg)) {
    lines.forEach((l, i) => { if (re.test(l)) found.push({ where: `${file}:${i + 1}`, doc: docAbove(lines, i) }) })
  }
  return found
}

function properties(pkg, container, name) {
  const open = new RegExp(`^(export )?(declare )?interface ${container}\\b`)
  const prop = new RegExp(`^\\s+${name}\\??:`)
  const found = []
  for (const { file, lines } of load(pkg)) {
    lines.forEach((l, i) => {
      if (!open.test(l)) return
      for (let j = i + 1; j < lines.length && !/^}/.test(lines[j]); j++) {
        if (prop.test(lines[j])) found.push({ where: `${file}:${j + 1}`, doc: docAbove(lines, j) })
      }
    })
  }
  return found
}

function cases(list) {
  return list.flatMap(({ pkg, symbols = [], props = [] }) => [
    ...symbols.map((s) => ({ pkg, label: s, find: () => declarations(pkg, s) })),
    ...props.map((p) => ({ pkg, label: `${p.container}.${p.name}`, find: () => properties(pkg, p.container, p.name) })),
  ])
}

for (const c of cases(DEPRECATED)) {
  test(`@nehorai/${c.pkg}: ${c.label} is marked @deprecated in the built d.ts`, () => {
    const found = c.find()
    assert.ok(found.length > 0, `declaration of ${c.label} not found in packages/${c.pkg}/dist/**/*.d.ts`)
    for (const d of found) assert.match(d.doc, /@deprecated/, `${d.where}: ${c.label} has no JSDoc @deprecated`)
  })
}

for (const c of cases(KEPT)) {
  test(`@nehorai/${c.pkg}: ${c.label} stays un-deprecated`, () => {
    const found = c.find()
    assert.ok(found.length > 0, `declaration of ${c.label} not found in packages/${c.pkg}/dist/**/*.d.ts`)
    for (const d of found) assert.doesNotMatch(d.doc, /@deprecated/, `${d.where}: ${c.label} must not be deprecated`)
  })
}
