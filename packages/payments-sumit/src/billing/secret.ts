/** `text` with every form of the key we send (as written, and as JSON writes it) removed. */
export function withoutSecret(text: string, apiKey: string): string {
  let out = text;
  for (const form of new Set([apiKey, JSON.stringify(apiKey).slice(1, -1)])) if (form !== '') out = out.split(form).join('<API key>');
  return out;
}
