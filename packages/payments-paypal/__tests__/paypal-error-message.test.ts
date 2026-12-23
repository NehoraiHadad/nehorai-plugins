import { describe, it, expect } from 'vitest';
import { mapPaypalError } from '../src/paypal-types.js';

// The error body is whatever PayPal (or a proxy in front of it) returned. The message is stored and
// logged, so only codes may enter it.
describe('mapPaypalError', () => {
  it.each([
    ['a numeric name and no message', { name: 123 }],
    ['an object message', { message: { text: 'x' }, name: 7 }],
    ['an empty message and name', { message: '', name: '' }],
    ['free text only', { message: 'buyer@example.com is blocked', name: 'Not allowed', details: [{ issue: 'see buyer@example.com', description: 'd' }] }],
    ['details that are not objects', { details: [null, 'x'] }],
    ['no body', null],
    ['non-string detail fields', { details: [{ issue: 5, description: {} }] }],
  ])('falls back to the HTTP status for %s', (_case, body) => {
    expect(mapPaypalError(body as never, 502)).toBe('PayPal request failed (HTTP 502)');
  });

  it('names the operation, the error and every issue', () => {
    const body = { name: 'UNPROCESSABLE_ENTITY', message: 'm', details: [{ issue: 'PLAN_INACTIVE', description: 'd' }, { issue: 'OTHER_1' }] };
    expect(mapPaypalError(body, 422, 'GET /v1/x')).toBe('PayPal GET /v1/x failed (HTTP 422, UNPROCESSABLE_ENTITY, PLAN_INACTIVE, OTHER_1)');
  });
});
