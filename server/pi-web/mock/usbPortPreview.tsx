/*
 * The USB port card alone, on a pretend board inside the page: `npm run dev:mock`, then /usbport.html. It is not part
 * of the built page. "Page opened over the cable": the page loses the board when the address on the cable changes.
 */
import "@mantine/core/styles.css";
import "@web/styles.css";

import { Checkbox, Container, Group, MantineProvider, NativeSelect, Stack } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { theme } from "@web/theme";
import { UsbPortCard } from "../src/pages/usbport/UsbPortCard";
import { type UsbPort, ROLE_NAMES, isRole } from "../src/pages/usbport/usbPort";
import { createPi } from "./pi";
import { type Board, BOARDS, createUsbPort, usbPortConfig } from "./usbPort";

const query = new URLSearchParams(window.location.search);
const board = (Object.keys(BOARDS) as Board[]).find((b) => b === query.get("board")) ?? "mangopi";
const asked = query.get("role");
const role = isRole(asked) ? asked : "off";
const cable = query.has("cable");

const pi = createPi();
const usbPort = createUsbPort({ board, config: usbPortConfig(role) });
const address = () => (usbPort.rpc("usb_port_get", {})!.body as UsbPort).state.address;
const opened = address();

window.fetch = async (input, init) => {
  const path = String(input);
  await new Promise((r) => setTimeout(r, 150));
  if (cable && address() !== opened) throw new TypeError("Failed to fetch");
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  const a = usbPort.rpc(path.replace("/api/rpc/", ""), body) ?? pi.handle(init?.method ?? "GET", path, body, new Headers(init?.headers).get("x-requested-with"));
  return new Response(JSON.stringify(a.body), { status: a.status });
};

function go(change: Record<string, string | null>) {
  for (const [k, v] of Object.entries(change)) if (v === null) query.delete(k);
    else query.set(k, v);
  window.location.search = query.toString();
}

function Preview() {
  const [client] = useState(() => new QueryClient());
  return (
    <MantineProvider theme={theme} defaultColorScheme="auto">
      <QueryClientProvider client={client}>
        <Container size="md" p="md">
          <Stack gap="md">
            <Group gap="sm" align="flex-end">
              <NativeSelect label="Board" value={board} onChange={(e) => go({ board: e.currentTarget.value })} data={Object.entries(BOARDS).map(([value, label]) => ({ value, label }))} />
              <NativeSelect label="Starts in" value={role} onChange={(e) => go({ role: e.currentTarget.value })} data={Object.entries(ROLE_NAMES).map(([value, label]) => ({ value, label }))} />
              <Checkbox label="Page opened over the cable" checked={cable} onChange={(e) => go({ cable: e.currentTarget.checked ? "1" : null })} mb={8} />
            </Group>
            <UsbPortCard pageHost={cable ? opened : "192.168.1.50"} />
          </Stack>
        </Container>
      </QueryClientProvider>
    </MantineProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Preview />);
