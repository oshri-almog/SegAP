/*
 * The USB port card (openwrt/PI-USB-PORT-DESIGN.md, section 9): what is on the port, its role and settings, and the
 * change that goes back by itself unless it is kept. It brings its own requests, so a page only has to place it.
 */
import { Alert, Badge, Box, Button, Group, Stack, Text } from "@mantine/core";
import { IconAlertTriangle, IconCheck, IconInfoCircle } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { InfoAlert, KeyValue, Loading, Mono, SectionCard } from "@web/components/basics";
import { isValidIpv4 } from "@web/lib/ipv4";
import { readPhoneConfig } from "@web/lib/phoneConfig";
import { type ConfigGet, rpc } from "../../api";
import { PendingBar } from "./PendingBar";
import { KEEP_MINUTES, ROLE_NAMES, type UsbPort, type UsbPortState, fieldProblems, internetRisk, openNow, overCable, pageAfter, pageUrl } from "./usbPort";
import { UsbPortForm } from "./UsbPortForm";
import { useUsbPort } from "./useUsbPort";

const ROLE_COLORS = { off: "gray", lan: "blue", wan: "teal" } as const;

function deviceText(s: UsbPortState): ReactNode {
  if (s.link === "never") return "None seen yet";
  const name = [s.hostName, s.hostAddress].filter((x) => x !== "").join(" · ") || "Unknown device";
  return s.link === "seen" ? name : `${name} (last seen; the board can't tell whether it is still plugged in)`;
}

function internetText({ role, internet }: UsbPortState): string {
  if (role === "off") return "Not over this port";
  if (internet === "stopped") return "None while SegAP is stopped";
  if (internet === "off") return "Switched off";
  if (internet === "none") return "None at the moment";
  return role === "lan" ? "The connected device uses the board's connection" : "From the connected device";
}

const MANAGEMENT = { page: null, ssh: "Only SSH and the console over the cable, not this page", console: "Only the console on the cable" } as const;

function PortState({ port }: { port: UsbPort }) {
  const s = port.state;
  const management = MANAGEMENT[openNow(port)];
  return (
    <Stack gap="sm">
      <KeyValue
        items={[
          ["Role", <Badge key="role" color={ROLE_COLORS[s.role]} variant="light">{ROLE_NAMES[s.role]}</Badge>],
          ["Board's address", s.address === "" ? "None yet" : <Mono key="ip">{`${s.address}/${s.prefix}`}</Mono>],
          ["Connected device", deviceText(s)],
          ["Internet", internetText(s)],
          management !== null && ["Management", management],
        ]}
      />
      {s.notice !== "" && <InfoAlert color="yellow">{s.notice}</InfoAlert>}
      {port.hint !== "" && (
        <Text size="xs" c="dimmed">
          {port.hint}
        </Text>
      )}
    </Stack>
  );
}

const RISKS = {
  ends: "The board gets its internet over this cable now. If it has no other connection, this page stops working when opened through Tailscale. Open it another way first, such as the home network.",
  address: "The board gets its internet over this cable now. If the new address does not work and it has no other connection, this page stops working when opened through Tailscale.",
} as const;

/** What the change does to the cable, to the board's own internet, and to this page if it came over the cable. */
function BeforeChange({ next, port, via }: { next: UsbPort["config"]; port: UsbPort; via: "yes" | "no" | "unknown" }) {
  const after = pageAfter(next, port);
  const address = typeof after === "object" && isValidIpv4(after.address) ? after.address : null;
  const same = address !== null && address === port.state.address;
  const risk = internetRisk(next, port);
  const warn = (via === "yes" && !same) || risk !== null;
  const other = `another way first, such as the home network${risk ? "" : " or Tailscale"}. Unless Keep is pressed there, the old setting returns.`;
  const page = same
    ? "It comes back at the same address."
    : address !== null
      ? `Afterwards open ${pageUrl(address)} on the connected device, log in and press Keep there.`
      : typeof after === "object"
        ? "Afterwards open it at the new address and press Keep there."
        : after === "picked"
          ? "The board picks the new address, and it is shown here when the change starts. Open it on the connected device, log in and press Keep there."
          : after === "given"
            ? `The new address comes from the connected device and isn't known in advance. Open this page ${other}`
            : `After this change the page can't be opened over the cable. Open it ${other}`;
  return (
    <Alert role="note" color={warn ? "orange" : "blue"} variant="light" icon={warn ? <IconAlertTriangle size={18} /> : <IconInfoCircle size={18} />}>
      <Stack gap={6}>
        <Text size="sm">The connected device loses the cable's connection for a few seconds. Then press Keep within {KEEP_MINUTES} minutes, or the old setting returns.</Text>
        {risk && <Text size="sm">{RISKS[risk]}</Text>}
        {next.role !== "off" && !next.manage && <Text size="sm">Afterwards only the console on the cable can manage the board from the connected device.</Text>}
        {via === "no" && address !== null && !same && (
          <Text size="sm">
            New address of the board on the cable: <Mono>{address}</Mono>
          </Text>
        )}
        {via !== "no" && (
          <Text size="sm">
            <b>{via === "yes" ? "This page was opened over the USB cable." : "If you opened this page over the USB cable:"}</b> {page}
          </Text>
        )}
      </Stack>
    </Alert>
  );
}

const OUTCOMES = {
  saved: { color: "teal", icon: <IconCheck size={18} />, text: "Saved." },
  kept: { color: "teal", icon: <IconCheck size={18} />, text: "The change is kept." },
  back: { color: "orange", icon: <IconAlertTriangle size={18} />, text: "The board went back to the old setting." },
  "not-taken": { color: "red", icon: <IconAlertTriangle size={18} />, text: "The connection broke, and the board still has the old setting. Try again." },
} as const;

/** [pageHost]: the address this page was opened at. */
export function UsbPortCard({ pageHost = window.location.hostname }: { pageHost?: string }) {
  // the stored settings, shared with the draft; not read again here, so an edit there keeps its revision
  const settings = useQuery({ queryKey: ["config"], queryFn: () => rpc<ConfigGet>("config_get"), staleTime: Infinity });
  const networks = useMemo(() => (settings.data ? readPhoneConfig(settings.data.config).groups : null), [settings.data]);
  const port = useUsbPort(networks);
  // presses of Apply that found a problem: the marks show, and the first marked field gets the focus
  const [tries, setTries] = useState(0);
  const form = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (tries > 0) form.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus();
  }, [tries]);
  // what became of Apply stands in its place, below a form that can be longer than a phone's screen
  const result = useRef<HTMLDivElement>(null);
  const waits = port.waiting && !port.sending;
  const known = port.pending !== null;
  const shown = !port.waiting ? port.outcome : null;
  useEffect(() => {
    result.current?.scrollIntoView({ block: "nearest" });
  }, [waits, known, shown, port.error]);

  const { data, config, next } = port;
  if (!data) {
    return (
      <SectionCard title="USB port">
        {port.loadError ? (
          <InfoAlert color="red" title="The USB port can't be read">
            {port.loadError.message}
          </InfoAlert>
        ) : (
          <Loading />
        )}
      </SectionCard>
    );
  }
  if (!data.supported || !config || !next) {
    return (
      <SectionCard title="USB port">
        <InfoAlert color="gray" title="Not available on this board">
          <Text size="sm">{data.reason || "It has no USB port that can act as a device."}</Text>
          {data.hint !== "" && (
            <Text size="sm" mt="xs" style={{ whiteSpace: "pre-line" }}>
              {data.hint}
            </Text>
          )}
        </InfoAlert>
      </SectionCard>
    );
  }

  const problems = fieldProblems(next, networks);
  const via = overCable(pageHost, data);
  const after = pageAfter(next, data);
  const wrong = Object.keys(problems).length > 0;
  const apply = () => {
    setTries(wrong ? tries + 1 : 0);
    if (!wrong) port.apply();
  };
  const outcome = shown && OUTCOMES[shown];
  return (
    <SectionCard title="USB port">
      <Stack gap="md">
        <PortState port={data} />
        {port.failed && (
          <InfoAlert color="red" title="This may be out of date">
            {port.failed.message}
          </InfoAlert>
        )}
        {!port.waiting && port.silent && <InfoAlert color="orange">The board does not answer at the moment. This is what it said last.</InfoAlert>}
        <Box ref={form}>
          <UsbPortForm config={config} onChange={port.change} readOnly={port.waiting} networks={networks} problems={tries > 0 ? problems : {}} />
        </Box>
        {(waits || outcome || port.error) && (
          // the margin: SaveBar can stand at the bottom of the screen, the header at the top
          <Stack ref={result} gap="md" style={{ scrollMarginBlock: 80 }}>
            {waits && (
              <PendingBar port={port} pending={port.pending} expected={typeof after === "object" ? after.address : ""} open={after !== "closed"} viaCable={via !== "no"} />
            )}
            {outcome && (
              <Alert color={outcome.color} variant="light" icon={outcome.icon} role="status">
                {outcome.text}
              </Alert>
            )}
            {port.error && (
              <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title={port.dirty ? "Not changed" : "That did not work"}>
                {port.error.message}
              </Alert>
            )}
          </Stack>
        )}
        {(port.dirty || port.sending) && (
          <>
            {port.toKeep ? (
              <BeforeChange next={next} port={data} via={via} />
            ) : (
              <Text size="sm" c="dimmed">
                Takes effect at once; the cable stays connected.
              </Text>
            )}
            <Group justify="flex-end" gap="xs">
              {tries > 0 && wrong && (
                <Text size="sm" c="red" role="alert">
                  Check the marked fields.
                </Text>
              )}
              <Button
                variant="default"
                disabled={port.sending}
                onClick={() => {
                  setTries(0);
                  port.discard();
                }}
              >
                Discard
              </Button>
              <Button onClick={apply} loading={port.sending}>
                Apply
              </Button>
            </Group>
          </>
        )}
      </Stack>
    </SectionCard>
  );
}
