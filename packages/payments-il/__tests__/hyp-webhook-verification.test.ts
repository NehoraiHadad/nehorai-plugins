import { describe, it, expect } from 'vitest';
import { HypProvider, HypWebhookHandler } from '../src/index.js';

// Hyp/CreditGuard callbacks carry no signature this package can check offline. Both checks used
// to accept any input (validateWebhookSignature returned !!webhookSecret; validateHMAC returned
// !!signature), so a forged "success" callback passed. Until a verified check exists, they reject.
const config = { terminalNumber: '0880000', user: 'u', password: 'p' };
const success = { resultCode: '000', transactionId: 'tx-1', amount: '1000' };

describe('Hyp webhook verification fails closed', () => {
  it('rejects any signature even when a webhook secret is configured', () => {
    const provider = new HypProvider({ ...config, webhookSecret: 'secret' });
    expect(provider.validateWebhookSignature(JSON.stringify(success), 'forged')).toBe(false);
    expect(provider.validateWebhookSignature(JSON.stringify(success), '')).toBe(false);
  });

  it('rejects without a webhook secret', () => {
    const provider = new HypProvider(config);
    expect(provider.validateWebhookSignature(JSON.stringify(success), 'anything')).toBe(false);
  });

  it('the handler rejects a well-formed callback with a forged signature', () => {
    expect(new HypWebhookHandler().validateSignature(success, 'forged', 'secret')).toBe(false);
  });

  it('the handler rejects a well-formed callback with no signature at all', () => {
    expect(new HypWebhookHandler().validateSignature(success)).toBe(false);
  });
});
