#!/usr/bin/env node
// Sandbox probes for docs/sandbox-checklist.md, against a SUMIT TEST organization only.
//
// Credentials come from the environment and nowhere else:
//   SUMIT_TEST_COMPANY_ID, SUMIT_TEST_API_KEY
// Load them from a file outside any repository, for example (bash):
//   set -a; . ~/.config/sumit-test.env; set +a; node scripts/sandbox/probe.mjs tokenize
// The key is never printed: every request and response printed here goes through redact().
// Card data is never typed here: the owner enters a SUMIT test card on the hosted page.
//
// Commands:
//   tokenize [returnPort]  beginredirect in Mode=TokenizeOnly; prints the hosted URL, then
//                          listens on http://localhost:<returnPort>/return (default 8787) and
//                          prints the return URL's parameters when the browser comes back.
//   redirect <mode> [port] beginredirect in any ExternalTokenizeMode (0 TokenizeOnly,
//                          2 ValidateCard; 4 Charge and 5 Authorize are refused here), then
//                          records the return like `tokenize`.
//   raw <path> <json>      one call to a read endpoint listed in READ_PATHS (Credentials added),
//                          printed redacted. Any other path is refused: nothing here moves money.
//   billing <port> [abandon|wait] [hours]
//                          SUMIT's hosted billing page (/billing/payments/beginredirect/, design
//                          D18 option B) for 1 ILS: a new customer (ExternalIdentifier
//                          probe-user-<ts>), one item, our reference as ExternalIdentifier,
//                          ExpirationHours <hours> (1-240, default 1), return and cancel URLs. The owner
//                          pays on the page; nothing is charged here. With "abandon" it only
//                          prints the link and the reference (the page is left unpaid).
//   recurring-saved <customerId> <paymentMethodId>
//                          ONE recurring/charge of 1 ILS a month for that customer, pinned to
//                          PaymentMethod { ID } (the valid first payment's method), Date_Start
//                          one month ahead; then lists the customer's standing orders.
//   recurring-cancel <customerId> <recurringItemId>
//                          cancels that standing order, then lists them again.
//   token-echo <identifier> <paymentId>
//                          reads the payment and its customer's payment method and prints only
//                          whether each stored token equals the hosted page's token.
//   charge <identifier> <MM/YYYY|none>
//                          ONE payments/charge of exactly 1 ILS on the test organization, with
//                          the token a hosted page returned for <identifier> (saved by the
//                          listener, see SUMIT_PROBE_SECRETS_DIR), with that expiry or none.
//                          Then reads the payment (payments/get) and the customer's payment
//                          methods (paymentmethods/getforcustomer). Nothing else moves money.
//
// SUMIT_PROBE_SECRETS_DIR: a directory outside every repository where the listener saves a
// returned token (<identifier>.token, mode 600) for `charge`. The token is never printed; only
// its length and character set are. Unset: the token is not kept.
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SumitTokenPayments } from '../../dist/index.js';

const BASE = 'https://api.sumit.co.il';
const companyId = Number(process.env.SUMIT_TEST_COMPANY_ID);
const apiKey = process.env.SUMIT_TEST_API_KEY;
if (!Number.isSafeInteger(companyId) || companyId <= 0 || !apiKey) {
  console.error('Set SUMIT_TEST_COMPANY_ID and SUMIT_TEST_API_KEY (see the header of this file).');
  process.exit(2);
}

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const SECRETS_DIR = process.env.SUMIT_PROBE_SECRETS_DIR;
if (SECRETS_DIR && (!isAbsolute(SECRETS_DIR) || !relative(REPO_ROOT, resolve(SECRETS_DIR)).startsWith('..'))) {
  console.error('SUMIT_PROBE_SECRETS_DIR must be an absolute path outside this repository.');
  process.exit(2);
}
const tokenFile = (identifier) => {
  if (!/^probe-(?:m\d-|b-)?\d+$/.test(identifier)) throw new Error('not a probe identifier');
  return join(SECRETS_DIR, `${identifier}.token`);
};

/** What a token looks like, without the token. */
function tokenFormat(t) {
  const charset = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)
    ? 'uuid'
    : /^\d+$/.test(t)
      ? 'digits'
      : /^[0-9a-f]+$/i.test(t)
        ? 'hex'
        : /^[A-Za-z0-9]+$/.test(t)
          ? 'alphanumeric'
          : 'other';
  return { length: t.length, charset };
}

/** Tokens read in this run: hidden wherever they appear in output. */
const knownTokens = [];

/** Replace the API key anywhere it appears, and any value of a key that names a secret. */
function redact(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  let out = text.split(apiKey).join('<API_KEY>');
  for (const t of knownTokens) out = out.split(t).join('<TOKEN>');
  // Any key that names a token, a CVV, a full card number, a track or Shva's raw record.
  return out.replace(/("[A-Za-z_]*(?:APIKey|Token|CVV|CardNumber|Card_Number|Track2|ResultRecord)"\s*:\s*)"[^"]*"/gi, '$1"<redacted>"');
}

/** fetch that records each exchange (status, headers that matter, body) for the report. */
function recordingFetch(log) {
  return async (url, init) => {
    // The client sends a one-shot stream; read it, then send the same bytes as a stream again,
    // so SUMIT sees the request exactly as the client shapes it (chunked, sent once).
    const sentText = await new Response(init.body).text();
    const res = await fetch(url, { ...init, body: new Blob([sentText]).stream(), duplex: 'half' });
    const text = await res.clone().text();
    log.push({
      url: String(url),
      request: JSON.parse(sentText),
      status: res.status,
      contentType: res.headers.get('content-type'),
      location: res.headers.get('location'),
      body: (() => {
        try {
          return JSON.parse(text);
        } catch {
          return text.slice(0, 2000);
        }
      })(),
    });
    return res;
  };
}

async function tokenize(port) {
  const log = [];
  const client = new SumitTokenPayments({ companyId, apiKey, fetch: recordingFetch(log) });
  const identifier = `probe-${Date.now()}`;
  const returnUrl = `http://localhost:${port}/return`;
  const r = await client.beginTokenize({ identifier, redirectUrl: returnUrl, currency: 'ILS' });
  console.log(redact({ exchange: log, result: r }));
  if (!r.ok) process.exit(1);
  awaitReturn(port, identifier, r.value.redirectUrl);
}

/** beginredirect in a mode that moves no money, then wait for the return. */
async function redirect(mode, port) {
  if (mode !== 0 && mode !== 2) {
    console.error('Only modes 0 (TokenizeOnly) and 2 (ValidateCard) are probed here: they move no money.');
    process.exit(2);
  }
  const identifier = `probe-m${mode}-${Date.now()}`;
  const returnUrl = `http://localhost:${port}/return`;
  const data = await post('/creditguy/gateway/beginredirect/', { Mode: mode, Identifier: identifier, RedirectURL: returnUrl, Currency: 0 });
  const url = data?.Data?.RedirectURL;
  if (typeof url !== 'string') process.exit(1);
  awaitReturn(port, identifier, url);
}

function awaitReturn(port, identifier, hostedUrl) {
  const returnUrl = `http://localhost:${port}/return`;
  console.log(`\nIdentifier: ${identifier}\nCreated: ${new Date().toISOString()}\nOpen this hosted page and enter a SUMIT test card:\n${hostedUrl}\n`);
  console.log(`Waiting on ${returnUrl} ...`);
  const server = createServer((req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`);
    if (url.pathname !== '/return' && url.pathname !== '/cancel') {
      res.writeHead(404).end();
      return;
    }
    const params = Object.fromEntries(url.searchParams);
    const token = url.searchParams.get('token');
    if (token) knownTokens.push(token);
    let tokenSaved = false;
    if (token && SECRETS_DIR) {
      writeFileSync(tokenFile(identifier), token, { mode: 0o600 });
      tokenSaved = true;
    }
    console.log(
      redact({
        at: new Date().toISOString(),
        method: req.method,
        path: url.pathname,
        paramNames: [...url.searchParams.keys()],
        params,
        ...(token ? { tokenFormat: tokenFormat(token), tokenSaved } : {}),
      })
    );
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('Recorded. You can close this tab.');
    server.close();
  });
  server.listen(port, '127.0.0.1');
}

/** Read endpoints only (swagger, June 2026): none of them changes anything at SUMIT. */
const READ_PATHS = new Set([
  '/billing/payments/list/',
  '/billing/payments/get/',
  '/billing/recurring/listforcustomer/',
  '/billing/paymentmethods/getforcustomer/',
  '/accounting/documents/list/',
  '/creditguy/gateway/gettransaction/',
]);

function raw(path, json) {
  if (!READ_PATHS.has(path)) {
    console.error(`raw is for read endpoints only: ${[...READ_PATHS].join(', ')}`);
    process.exit(2);
  }
  return post(path, JSON.parse(json ?? '{}'));
}

/** One POST, sent once: the body is a one-shot stream, so fetch cannot send it again (see transport.ts). */
async function post(path, fields) {
  const bytes = new TextEncoder().encode(JSON.stringify({ Credentials: { CompanyID: companyId, APIKey: apiKey }, ...fields }));
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: new ReadableStream({ start: (c) => (c.enqueue(bytes), c.close()) }),
    duplex: 'half',
    redirect: 'manual',
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text.slice(0, 4000);
  }
  console.log(redact({ path, status: res.status, body: parsed }));
  return parsed;
}

/**
 * ONE payments/charge of 1 ILS with a saved token (the test organization's test terminal), then
 * the reads that show what it created. The body is the client's shape (purchaseBody in
 * src/token/token-payments.ts), with the expiry optional so the probe can ask whether SUMIT
 * needs it.
 */
async function charge(identifier, expiry) {
  if (!SECRETS_DIR) {
    console.error('Set SUMIT_PROBE_SECRETS_DIR (see the header).');
    process.exit(2);
  }
  const m = /^(\d{2})\/(\d{4})$/.exec(expiry ?? '');
  if (expiry !== 'none' && !m) {
    console.error('Expiry is MM/YYYY or none.');
    process.exit(2);
  }
  const token = readFileSync(tokenFile(identifier), 'utf8');
  if (token.length < 4) throw new Error('the saved token is too short to be one');
  knownTokens.push(token);
  const reference = `probe-charge-${Date.now()}`;
  console.log(redact({ reference, identifier, expiry, amount: '1 ILS', tokenFormat: tokenFormat(token) }));
  const data = await post('/billing/payments/charge/', {
    Customer: { ExternalIdentifier: `probe-${identifier}`, SearchMode: 2, Name: 'Probe customer' },
    PaymentMethod: {
      Type: 1,
      CreditCard_Token: token,
      ...(m ? { CreditCard_ExpirationMonth: Number(m[1]), CreditCard_ExpirationYear: Number(m[2]) } : {}),
    },
    Items: [{ Item: { Name: 'Sandbox probe' }, Quantity: 1, UnitPrice: 1, Currency: 'ILS', Description: reference }],
    VATIncluded: true,
  });
  console.log(redact({ tokenEchoed: data?.Data?.Payment?.PaymentMethod?.CreditCard_Token === token }));
  const paymentId = data?.Data?.Payment?.ID;
  const customerId = data?.Data?.CustomerID ?? data?.Data?.Payment?.CustomerID;
  if (paymentId) await post('/billing/payments/get/', { PaymentID: paymentId });
  if (customerId) await post('/billing/paymentmethods/getforcustomer/', { Customer: { ID: customerId }, IncludeInactive: true });
}

/** Whether a payment's and its customer's stored token is the one the hosted page returned: yes/no only. */
async function tokenEcho(identifier, paymentId) {
  const token = readFileSync(tokenFile(identifier), 'utf8');
  knownTokens.push(token);
  const p = await post('/billing/payments/get/', { PaymentID: Number(paymentId) });
  const pm = p?.Data?.Payment?.PaymentMethod;
  const c = await post('/billing/paymentmethods/getforcustomer/', { Customer: { ID: p?.Data?.Payment?.CustomerID }, IncludeInactive: true });
  console.log(redact({ paymentTokenIsTheReturnedToken: pm?.CreditCard_Token === token, customerTokenIsTheReturnedToken: c?.Data?.PaymentMethod?.CreditCard_Token === token }));
}

async function billing(port, abandon, hours = 1) {
  if (!Number.isInteger(hours) || hours < 1 || hours > 240) throw new Error('ExpirationHours is 1-240 (swagger)');
  const now = Date.now();
  const reference = `probe-b-${now}`;
  const data = await post('/billing/payments/beginredirect/', {
    Customer: { ExternalIdentifier: `probe-user-${now}`, SearchMode: 2, Name: 'Probe customer B' },
    Items: [{ Item: { Name: 'Sandbox probe B' }, Quantity: 1, UnitPrice: 1, Currency: 'ILS', Description: reference }],
    VATIncluded: true,
    ExternalIdentifier: reference,
    ExpirationHours: hours,
    RedirectURL: `http://localhost:${port}/return`,
    CancelRedirectURL: `http://localhost:${port}/cancel`,
  });
  const url = data?.Data?.RedirectURL;
  if (typeof url !== 'string') process.exit(1);
  if (abandon) {
    console.log(`\nAbandoned page. Reference: ${reference}\nCreated: ${new Date().toISOString()}\n${url}`);
    return;
  }
  awaitReturn(port, reference, url);
}

const monthAhead = () => {
  const d = new Date();
  d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 10);
};

async function recurringSaved(customerId, paymentMethodId) {
  const id = Number(customerId);
  const method = Number(paymentMethodId);
  if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(method) || method <= 0) throw new Error('customer id and payment method id');
  const reference = `probe-r-${Date.now()}`;
  const dateStart = monthAhead();
  console.log(redact({ reference, customerId: id, dateStart, amount: '1 ILS monthly', paymentMethodId: method }));
  await post('/billing/recurring/charge/', {
    Customer: { ID: id },
    PaymentMethod: { ID: method },
    Items: [{ Item: { Name: 'Sandbox probe B recurring' }, Quantity: 1, UnitPrice: 1, Currency: 'ILS', Date_Start: dateStart, Duration_Months: 1, Recurrence: 0, Description: reference }],
    VATIncluded: true,
  });
  await post('/billing/recurring/listforcustomer/', { Customer: { ID: id }, IncludeInactive: true });
}

async function recurringCancel(customerId, itemId) {
  const id = Number(customerId);
  const item = Number(itemId);
  if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(item) || item <= 0) throw new Error('ids');
  await post('/billing/recurring/cancel/', { Customer: { ID: id }, RecurringCustomerItemID: item });
  await post('/billing/recurring/listforcustomer/', { Customer: { ID: id }, IncludeInactive: true });
}

const [command, ...args] = process.argv.slice(2);
if (command === 'tokenize') await tokenize(Number(args[0] ?? 8787));
else if (command === 'redirect') await redirect(Number(args[0]), Number(args[1] ?? 8789));
else if (command === 'raw') await raw(args[0], args[1]);
else if (command === 'charge') await charge(args[0], args[1]);
else if (command === 'billing') await billing(Number(args[0] ?? 8793), args[1] === 'abandon', Number(args[2] ?? 1));
else if (command === 'recurring-saved') await recurringSaved(args[0], args[1]);
else if (command === 'recurring-cancel') await recurringCancel(args[0], args[1]);
else if (command === 'token-echo') await tokenEcho(args[0], args[1]);
else {
  console.error('Usage: probe.mjs tokenize [port] | redirect <0|2> [port] | raw </path/> [json]');
  process.exit(2);
}
