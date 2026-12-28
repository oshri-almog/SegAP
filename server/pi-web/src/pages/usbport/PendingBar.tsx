/* A change of the USB port that is under way: what to do, the new address, Keep and Go back with the time left. */
import { Alert, Anchor, Button, Group, Stack, Text } from "@mantine/core";
import { IconClock } from "@tabler/icons-react";
import { useNow } from "@web/components/basics";
import { type UsbPending, clock, pageUrl, roleName } from "./usbPort";
import type { useUsbPort } from "./useUsbPort";

interface Props {
  port: Pick<ReturnType<typeof useUsbPort>, "deadline" | "silent" | "failed" | "ending" | "keep" | "goBack">;
  /** Null: sent, and no answer yet. */
  pending: UsbPending | null;
  /** The address to expect while the board has not said it. */
  expected: string;
  /** Whether this page can be opened over the cable after the change. */
  open: boolean;
  /** This page came over the cable, or may have. */
  viaCable: boolean;
}

export function PendingBar({ port, pending, expected, open, viaCable }: Props) {
  const now = useNow(1000); // up to a second old
  const left = Math.max(0, Math.min(pending?.secondsLeft ?? 0, Math.ceil(((port.deadline ?? 0) - now) / 1000)));
  const over = pending !== null && left === 0;
  const address = pending?.newAddress || expected;
  const title = !pending ? "Changing the USB port…" : pending.from === pending.to ? `USB port: new ${roleName(pending.to)} settings` : `USB port: ${roleName(pending.from)} → ${roleName(pending.to)}`;
  const text = port.failed
    ? "The board can't be asked how the change stands. Unless it is kept, the old setting returns by itself."
    : !port.silent
      ? "Check that the connected device works as you want, then press Keep. Otherwise the old setting returns by itself."
      : over
        ? "The board does not answer here. If you pressed Keep at its new address, go on there."
        : "The board does not answer here at the moment. Unless the change is kept, it returns to the old setting by itself.";
  // the board can lose its internet with the role WAN, and Tailscale with it
  const other = pending?.from === "wan" && pending.to !== "wan" ? "the home network" : "the home network or Tailscale";
  return (
    // not one live region: the time left would be read out every second
    <Alert color="orange" variant="light" icon={<IconClock size={18} />} role="group" aria-label="Change of the USB port">
      <Stack gap="xs">
        <Stack gap={4} role="status">
          <Text size="sm" fw={700} style={{ color: "var(--alert-color)" }}>
            {title}
          </Text>
          <Text size="sm">{text}</Text>
        </Stack>
        {address !== "" && (
          <Text size="sm">
            Address of the board on the cable:{" "}
            {open ? (
              <Anchor href={pageUrl(address)} size="sm" ff="monospace">
                {address}
              </Anchor>
            ) : (
              <Text span size="sm" ff="monospace">
                {address}
              </Text>
            )}
          </Text>
        )}
        {viaCable && !over && (
          <Text size="sm">
            {open && address !== ""
              ? "If this page stops working, open that address on the connected device, log in and press Keep there."
              : `If this page stops working, open it another way, such as ${other}, and press Keep there.`}
          </Text>
        )}
        {pending && (
          <Group justify="space-between" gap="sm">
            <Text size="sm" fw={600} role="timer" aria-live="off" style={{ fontVariantNumeric: "tabular-nums" }}>
              {over ? "The time is up: the old setting returns." : `The old setting returns in ${clock(left)}`}
            </Text>
            <Group gap="xs">
              <Button variant="default" onClick={port.goBack} loading={port.ending === "revert"} disabled={over || port.ending !== null}>
                Go back
              </Button>
              <Button onClick={port.keep} loading={port.ending === "keep"} disabled={over || port.ending !== null}>
                Keep
              </Button>
            </Group>
          </Group>
        )}
      </Stack>
    </Alert>
  );
}
