/**
 * Zod 4 applies .default() values even inside .partial(), so a partial update
 * would reset fields the caller never sent. This keeps only the fields in the
 * request body.
 */
export function onlySent(parsed, body) {
    const sent = new Set(Object.keys((body ?? {})));
    return Object.fromEntries(Object.entries(parsed).filter(([key]) => sent.has(key)));
}
