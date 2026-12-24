/*
 * The demo build's entry (vite.config.ts points index.html here in `--mode demo`): the mock server is installed
 * before the app's own entry runs. Modules run in import order, so ./install patches fetch and WebSocket first.
 */
import "./install";
import "../main";
