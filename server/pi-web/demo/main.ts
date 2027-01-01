/*
 * The public demo's entry (vite.config.ts points index.html here in `--mode demo`): the pretend Pi is in place before the
 * page's own entry runs. Modules run in the order of their imports.
 */
import "./install";
import "../src/main";
