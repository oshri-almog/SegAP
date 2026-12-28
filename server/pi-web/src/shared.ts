/*
 * What the shared editors use of @segap/shared at run time (vite.config.ts puts this file in its place). Types come from
 * the real package. An import that is not here fails the build: add it only if it doesn't need zod.
 */

/** Stands for a password in an answer; sent back unchanged, it keeps the stored one (shared/src/api.ts). */
export const SECRET_MASK = "••••••";
