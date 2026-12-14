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
//   raw <path> <json>      one call to any read endpoint (Credentials added), printed redacted.
// Money calls are deliberately not commands: they go through the client with explicit flags
// once the tokenize facts are recorded.
import { createServer } from 'node:http';
import { SumitTokenPayments } from '../../dist/index.js';

const BASE = 'https://api.sumit.co.il';
const companyId = Number(process.env.SUMIT_TEST_COMPANY_ID);
const apiKey = process.env.SUMIT_TEST_API_KEY;
if (!Number.isSafeInteger(companyId) || companyId <= 0 || !apiKey) {
  console.error('Set SUMIT_TEST_COMPANY_ID and SUMIT_TEST_API_KEY (see the header of this file).');
  process.exit(2);
}

/** Replace the API key anywhere it appears, and any value of a key that names a secret. */
function redact(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return text
    .split(apiKey)
    .join('<API_KEY>')
    .replace(/("(?:APIKey|CreditCard_Token|Token|CreditCard_CVV)"\s*:\s*)"[^"]*"/gi, '$1"<redacted>"');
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
  const data = await raw('/creditguy/gateway/beginredirect/', JSON.stringify({ Mode: mode, Identifier: identifier, RedirectURL: returnUrl, Currency: 0 }));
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
    if (url.pathname !== '/return') {
      res.writeHead(404).end();
      return;
    }
    const params = Object.fromEntries(url.searchParams);
    console.log(
      redact({
        at: new Date().toISOString(),
        method: req.method,
        paramNames: [...url.searchParams.keys()],
        params,
      })
    );
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('Recorded. You can close this tab.');
    server.close();
  });
  server.listen(port, '127.0.0.1');
}

async function raw(path, json) {
  const body = { Credentials: { CompanyID: companyId, APIKey: apiKey }, ...JSON.parse(json ?? '{}') };
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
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

const [command, ...args] = process.argv.slice(2);
if (command === 'tokenize') await tokenize(Number(args[0] ?? 8787));
else if (command === 'redirect') await redirect(Number(args[0]), Number(args[1] ?? 8789));
else if (command === 'raw' && args[0]?.startsWith('/')) await raw(args[0], args[1]);
else {
  console.error('Usage: probe.mjs tokenize [port] | redirect <0|2> [port] | raw </path/> [json]');
  process.exit(2);
}
