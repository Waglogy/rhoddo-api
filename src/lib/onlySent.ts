/**
 * Zod 4 applies .default() values even inside .partial(), so a partial update
 * would reset fields the caller never sent. This keeps only the fields in the
 * request body.
 */
export function onlySent<T extends object>(parsed: T, body: unknown): Partial<T> {
  const sent = new Set(Object.keys((body ?? {}) as object));
  return Object.fromEntries(Object.entries(parsed).filter(([key]) => sent.has(key))) as Partial<T>;
}
