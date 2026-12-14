import { describe, it, expect } from 'vitest';
import { mapPaypalError } from '../src/paypal-types.js';

// The error body is whatever PayPal (or a proxy in front of it) returned; only string fields
// may become the message, and the result is always a non-empty string.
describe('mapPaypalError', () => {
  it.each([
    ['a numeric name and no message', { name: 123 }],
    ['an object message', { message: { text: 'x' }, name: 7 }],
    ['an empty message and name', { message: '', name: '' }],
    ['non-string detail fields', { details: [{ issue: 5, description: {} }] }],
  ])('falls back to the HTTP status for %s', (_case, body) => {
    expect(mapPaypalError(body as never, 502)).toBe('PayPal request failed (HTTP 502)');
  });

  it('prefers message, then the first detail, then name', () => {
    expect(mapPaypalError({ message: 'm', name: 'N' } as never, 400)).toBe('m');
    expect(mapPaypalError({ name: 'N', details: [{ issue: 'I', description: 'd' }] } as never, 400)).toBe('I: d');
    expect(mapPaypalError({ name: 'N' } as never, 400)).toBe('N');
  });
});
