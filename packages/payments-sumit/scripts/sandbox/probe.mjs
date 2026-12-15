#!/usr/bin/env node
// Sandbox probes for docs/sandbox-checklist.md, against a SUMIT TEST organization only.
//
// Credentials come from the environment and nowhere else:
//   SUMIT_TEST_COMPANY_ID, SUMIT_TEST_API_KEY
// Load them from a file outside any repository, for example (bash):
//   set -a; . ~/.config/sumit-test.env; set +a; node scripts/sandbox/probe.mjs checkout 8793
// The key is never printed: every request and response printed here goes through redact().
// Card data is never typed here: the owner enters a SUMIT test card on the hosted page.
// Build first (pnpm build): the probe imports the package from dist/.
//
// Commands (each drives the adapter, SumitBilling from dist/, so the probe tests what ships):
//   checkout <port> [abandon|wait] [hours] [customerExternalId]
//                          beginCheckout for 1 ILS (design D18 option B): a new customer
//                          (probe-user-<ts>) unless one is named, our reference probe-b-<ts>, the card saved,
//                          ExpirationHours <hours> (1-240, default 1). The owner pays on the page;
//                          nothing is charged here. The listener on http://localhost:<port>
//                          records the return (or cancel) and then reads the payment it names
//                          (getPayment). With "abandon" it only prints the link and the reference.
//   confirm <reference> <fromISO> <toISO>
//                          findPaymentsByReference over the window, and checkoutOutcome for 1 ILS.
//   subscribe <customerId> <paymentMethodId> [today|YYYY-MM-DD]
//                          ONE subscribeOnSavedMethod of 1 ILS a month, pinned to that payment
//                          method, first charge on that date (default one month ahead; "today"
//                          CHARGES the card now); then findRecurringByReference.
//   cancel <customerId> <recurringItemId>
//                          cancelRecurring, then lists the customer's standing orders.
//   raw <path> <json>      one call to a read endpoint listed in READ_PATHS (Credentials added),
//                          printed redacted. Any other path is refused.
//
// Every exchange is printed through redact(): the API key and any card token never are.
import { createServer } from 'node:http';
import { SumitBilling, checkoutOutcome } from '../../dist/index.js';

const BASE = 'https://api.sumit.co.il';
const companyId = Number(process.env.SUMIT_TEST_COMPANY_ID);
const apiKey = process.env.SUMIT_TEST_API_KEY;
if (!Number.isSafeInteger(companyId) || companyId <= 0 || !apiKey) {
  console.error('Set SUMIT_TEST_COMPANY_ID and SUMIT_TEST_API_KEY (see the header of this file).');
  process.exit(2);
}
const AMOUNT = { amountMinor: 100, currency: 'ILS' };

/** Replace the API key anywhere it appears, and any value of a key that names a secret. */
function redact(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, (_k, v) => (v instanceof Date ? v.toISOString() : v), 2);
  // The key as written, and as JSON writes it inside a string (quotes and backslashes escaped).
  const forms = [apiKey, JSON.stringify(apiKey).slice(1, -1)];
  let out = text;
  for (const f of forms) out = out.split(f).join('<API_KEY>');
  // A secret-named key's whole JSON string value, escapes included.
  return out.replace(/("[A-Za-z_]*(?:APIKey|Token|CVV|CardNumber|Card_Number|Track2|ResultRecord)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"<redacted>"');
}

/** fetch that prints each exchange, redacted, and passes the request through unchanged (sent once). */
function recordingFetch() {
  return async (url, init) => {
    const sentText = await new Response(init.body).text();
    const res = await fetch(url, { ...init, body: new Blob([sentText]).stream(), duplex: 'half' });
    const text = await res.clone().text();
    // Printed as the exact text sent and received: JSON.parse would round int64 ids and keep only
    // the last value of a key named twice, and the recordings must show neither.
    console.log(redact(`${String(url)}\nrequest: ${sentText}\nHTTP ${res.status}\nbody: ${text}\n`));
    return res;
  };
}
const client = new SumitBilling({ companyId, apiKey, fetch: recordingFetch() });

async function checkout(port, abandon, hours, customer) {
  const now = Date.now();
  const reference = `probe-b-${now}`;
  const r = await client.beginCheckout({
    reference,
    customer: { externalIdentifier: customer ?? `probe-user-${now}`, name: 'Probe customer B' },
    items: [{ name: 'Sandbox probe B', unitAmountMinor: 100 }],
    currency: 'ILS',
    redirectUrl: `http://localhost:${port}/return`,
    cancelUrl: `http://localhost:${port}/cancel`,
    expirationHours: hours,
    saveCard: true,
  });
  console.log(redact({ result: r }));
  if (!r.ok) process.exit(1);
  console.log(redact(`\nReference: ${reference}\nCreated: ${new Date(now).toISOString()}\n${r.value.redirectUrl}\n`));
  if (abandon) return;
  console.log(`Waiting on http://localhost:${port}/return ...`);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`);
    if (url.pathname !== '/return' && url.pathname !== '/cancel') {
      res.writeHead(404).end();
      return;
    }
    const hint = client.readCheckoutReturn(url.searchParams);
    console.log(redact({ at: new Date().toISOString(), path: url.pathname, params: Object.fromEntries(url.searchParams), hint }));
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('Recorded. You can close this tab.');
    server.close();
    if (hint.paymentId) console.log(redact({ getPayment: await client.getPayment(hint.paymentId) }));
  });
  server.listen(port, '127.0.0.1');
}

async function confirm(reference, from, to) {
  const r = await client.findPaymentsByReference(reference, { from: new Date(from), to: new Date(to) });
  console.log(redact({ listing: r, outcome: r.ok ? checkoutOutcome(r.value, AMOUNT) : null }));
}

/** The same day next month, or that month's last day (31 January → 28 or 29 February). */
const monthAhead = () => {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(now.getUTCDate(), last))).toISOString().slice(0, 10);
};

async function subscribe(customerId, paymentMethodId, start = monthAhead()) {
  const reference = `probe-r-${Date.now()}`;
  const r = await client.subscribeOnSavedMethod({ reference, customerId, paymentMethodId, amount: AMOUNT, item: { name: 'Sandbox probe B recurring' }, ...(start === 'today' ? {} : { dateStart: start }) });
  console.log(redact({ reference, result: r }));
  console.log(redact({ lookup: await client.findRecurringByReference(reference, { id: customerId }) }));
}

async function cancel(customerId, recurringItemId) {
  console.log(redact({ result: await client.cancelRecurring({ customerId, recurringItemId }) }));
  console.log(redact({ lookup: await client.findRecurringByReference('probe-none', { id: customerId }) }));
}

/** Read endpoints only (swagger 2026-12-14): none of them changes anything at SUMIT. */
const READ_PATHS = new Set([
  '/billing/payments/list/',
  '/billing/payments/get/',
  '/billing/recurring/listforcustomer/',
  '/billing/paymentmethods/getforcustomer/',
  '/accounting/documents/list/',
]);

/**
 * One POST of a read, sent once. The fields are sent as written (an int64 id past 2^53 is not
 * rounded): the JSON object text is checked, then spliced after the credentials.
 */
async function raw(path, json = '{}') {
  if (!READ_PATHS.has(path)) {
    console.error(`raw is for read endpoints only: ${[...READ_PATHS].join(', ')}`);
    process.exit(2);
  }
  const fields = json.trim();
  const parsed = JSON.parse(fields);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('the fields are one JSON object');
  if (Object.hasOwn(parsed, 'Credentials')) throw new Error('Credentials are added here');
  const inner = fields.slice(1, -1).trim();
  const body = `{"Credentials":${JSON.stringify({ CompanyID: companyId, APIKey: apiKey })}${inner ? `,${inner}` : ''}}`;
  await recordingFetch()(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: new Blob([body]).stream(),
    duplex: 'half',
    redirect: 'manual',
  });
}

const [command, ...args] = process.argv.slice(2);
if (command === 'checkout') await checkout(Number(args[0] ?? 8793), args[1] === 'abandon', Number(args[2] ?? 1), args[3]);
else if (command === 'confirm') await confirm(args[0], args[1], args[2]);
else if (command === 'subscribe') await subscribe(args[0], args[1], args[2]);
else if (command === 'cancel') await cancel(args[0], args[1]);
else if (command === 'raw') await raw(args[0], args[1]);
else {
  console.error('Usage: probe.mjs checkout <port> [abandon] [hours] | confirm <ref> <from> <to> | subscribe <customerId> <methodId> | cancel <customerId> <itemId> | raw </path/> [json]');
  process.exit(2);
}
