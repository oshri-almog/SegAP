import "@mantine/core/styles.css";
import "@mantine/notifications/styles.css";
import "@mantine/charts/styles.css";
import "@mantine/dates/styles.css";
import "./styles.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { takeConsoleCode } from "./api/client";
import { DEMO } from "./demo/flag";
import { registerServiceWorker } from "./pwa";

// The local console's link (/#code=…): keep its code for this tab and take it out of the address bar, before the
// router reads the URL.
takeConsoleCode();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Not in the public demo (src/demo/main.ts starts it): its page is not a server's, and a worker would cache it as one.
if (!DEMO) registerServiceWorker();
