/*
 * Whether this is the public demo build (`npm run build:demo`, `vite --mode demo`). vite.config.ts defines
 * import.meta.env.VITE_DEMO as "true" or "false" at build time, so in a normal build every `if (DEMO)` branch is
 * dead code and the bundler drops it, demo modules included.
 */
export const DEMO: boolean = import.meta.env.VITE_DEMO === "true";

/** Where the demo's banner points. */
export const DEMO_REPO_URL = "https://github.com/oshri-almog/SegAP";
