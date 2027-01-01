/*
 * In the place of zod (vite.config.ts): the shared rules sit in the same files as the server's schemas, which this page
 * never uses, and the library is too big for it. Every schema is this one object, whatever is called on it.
 */
const nothing: unknown = new Proxy(() => undefined, { get: () => nothing, apply: () => nothing });

export const z = nothing;
