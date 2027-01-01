/*
 * What the shared editors use of @segap/shared at run time (vite.config.ts puts this file in its place): the rules of the
 * configuration, from where they are. Types come from the real package. An import that is not here fails the build: add it
 * only if it works without zod, whose schemas are empty in this page (nozod.ts).
 */
export * from "../../shared/src/segapConfig";
export * from "../../shared/src/esp32Config";

/** Stands for a password in an answer; sent back unchanged, it keeps the stored one (shared/src/api.ts). */
export const SECRET_MASK = "••••••";
