/*
 * USB: the board's own USB port (where it has one that can act as a device), and the HaLow boards plugged into the Pi:
 * SegAP's links to them, their settings, firmware and login. A link takes effect at once, without Save & Apply. What is
 * done over a board's console runs in the background, and the page follows it.
 */
import { Alert, Badge, Button, Drawer, Group, Menu, Radio, Stack, Text, TextInput } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle, IconArrowsExchange, IconDots, IconKey, IconPencil, IconPlus, IconSettings, IconTrash } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Empty, Hint, InfoAlert, Loading, Mono, SectionCard } from "@web/components/basics";
import { DASH, formatDuration } from "@web/lib/format";
import { normalizeSerial } from "@web/lib/ipv4";
import { MAX_USB_LINKS, type PhoneConfig, type UsbLink, readUsbLink, suggestUsbLink } from "@web/lib/phoneConfig";
import { EditorTable } from "@web/pages/devices/config/EditorTable";
import { LinkForm } from "@web/pages/devices/config/UsbLinksEditor";
import { rpc } from "../api";
import { BoardDrawer, PasswordReset } from "../components/BoardDrawer";
import { Actions, Failed, PageTitle, Warnings, ask, useAction } from "../components/parts";
import { useDraft } from "../draft";
import { BOARD_IS_ROUTER, FIXES, PI_IS_ROUTER, boardFacts, linkLine } from "../lib/boards";
import { plain } from "../lib/words";
import { SAVE_LABEL } from "../SaveBar";
import { ANSWER_MS, usePending, usePlatform } from "../status";
import type { BoardSummary, LinkSaved, LinkStatus, UsbBoard, UsbStatus } from "../types";
import { UsbPortCard } from "./usbport/UsbPortCard";
import type { UsbPort } from "./usbport/usbPort";

const TONES = { ok: "teal", wait: "blue", off: "gray", problem: "orange" } as const;
/** An answer of the Pi while it talks to a board. */
const BOARD_MS = 60_000;

/** While the page is open the Pi asks the boards for fresh readings. */
function useWatch(): void {
  useEffect(() => {
    const watch = (on: boolean) => void rpc("watch", { on, seconds: on ? 30 : 0 }, ANSWER_MS).catch(() => {});
    watch(true);
    const t = setInterval(() => watch(true), 20_000);
    return () => {
      clearInterval(t);
      watch(false);
    };
  }, []);
}

/** The card of the port that joins this board to a computer or router: only on boards that have one. */
function Port() {
  const has = useQuery({ queryKey: ["usb_port_there"], queryFn: () => rpc<UsbPort>("usb_port_get", {}, ANSWER_MS), staleTime: Infinity, retry: false });
  return has.data?.supported ? <UsbPortCard /> : null;
}

interface Editing {
  link: UsbLink;
  isNew: boolean;
  subnets: string[];
}

function LinkCard({ link, status, locked, onEdit, onManage, onReset, run }: {
  link: UsbLink;
  status: LinkStatus | undefined;
  locked: boolean;
  onEdit: () => void;
  onManage: () => void;
  onReset: () => void;
  run: { direction: (id: string, mode: string) => void; move: (id: string) => void; remove: (id: string) => void; busy: boolean };
}) {
  const line = status ? linkLine(status) : { text: "Not set up yet", tone: "wait" as const, fix: undefined };
  const board = status?.board;
  const name = link.name || link.id;
  const off = locked || run.busy || status?.op !== undefined;
  const other = link.mode === PI_IS_ROUTER ? BOARD_IS_ROUTER : PI_IS_ROUTER;
  const reachable = status?.state === "up" && !!status.peer && !status.reason?.startsWith("no_peer");
  return (
    <SectionCard>
      <Stack gap="sm">
        <Group gap="xs">
          <Text fw={600}>{name}</Text>
          <Badge color={TONES[line.tone]} variant="light" tt="none" style={{ height: "auto", whiteSpace: "normal" }} styles={{ label: { whiteSpace: "normal" } }}>
            {line.text}
          </Badge>
        </Group>
        <Text size="sm">
          This board {link.mode === PI_IS_ROUTER ? "gets its connection from the Pi." : "gives the Pi a connection: the Pi joins its network."}
          {link.internetSource && link.mode === BOARD_IS_ROUTER && " Networks can use its internet."}
        </Text>
        <Text size="xs" c="dimmed">
          {[`serial number ${link.serial}`, ...boardFacts(board?.summary), status?.ip && `the Pi's address there ${status.ip}`].filter(Boolean).join(" · ")}
        </Text>
        {status?.opError && <Failed title="The last action failed" error={status.opError} />}
        {board?.wrongPassword ? (
          <Alert color="orange" variant="light" icon={<IconKey size={18} />} title="SegAP doesn't know the board's password">
            <Text size="sm">Enter it under "Board settings", or set a new one over the cable.</Text>
          </Alert>
        ) : (
          board?.error && <Text size="sm" c="orange">{plain(board.error)}</Text>
        )}
        <Actions>
          {line.fix && (
            <Button disabled={off} onClick={() => (line.fix === "move" ? run.move(link.id) : run.direction(link.id, link.mode))}>
              {FIXES[line.fix]}
            </Button>
          )}
          <Button variant="default" leftSection={<IconPencil size={16} />} disabled={off} onClick={onEdit}>
            Edit
          </Button>
          {reachable && (
            <Button variant="default" leftSection={<IconSettings size={16} />} disabled={off} onClick={onManage}>
              Board settings
            </Button>
          )}
          <Menu position="bottom-end" withArrow>
            <Menu.Target>
              <Button variant="default" rightSection={<IconDots size={16} />} disabled={off} aria-label={`More for ${name}`}>
                More
              </Button>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item
                leftSection={<IconArrowsExchange size={16} />}
                onClick={() =>
                  ask({
                    title: `Switch the direction of ${name}?`,
                    text: `Afterwards ${other === PI_IS_ROUTER ? "the board gets its connection from the Pi" : "the Pi joins the board's network"}. The board restarts, which takes about 15 seconds; what uses it is cut off meanwhile.`,
                    yes: "Switch",
                    onYes: () => run.direction(link.id, other),
                  })
                }
              >
                Switch direction
              </Menu.Item>
              <Menu.Item leftSection={<IconKey size={16} />} onClick={onReset}>
                Set a new board password
              </Menu.Item>
              <Menu.Item
                leftSection={<IconTrash size={16} />}
                color="red"
                onClick={() =>
                  ask({
                    title: `Delete the link to ${name}?`,
                    text: "SegAP stops using the board, and networks can no longer reach what is behind it. This happens at once and does not go back by itself. The board keeps its own settings.",
                    yes: "Delete",
                    danger: true,
                    onYes: () => run.remove(link.id),
                  })
                }
              >
                Delete
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        </Actions>
      </Stack>
    </SectionCard>
  );
}

/** Turning on a board's USB networking: which way round. */
function askNetworking(board: UsbBoard, onYes: (mode: string) => void): void {
  let mode: string = BOARD_IS_ROUTER;
  ask({
    title: "Turn on the board's USB networking?",
    text: (
      <Stack gap="sm">
        <Text size="sm">The board {board.serial} is told over the cable and restarts, which takes about 15 seconds. Then it is added here.</Text>
        <Radio.Group defaultValue={mode} onChange={(v) => (mode = v)}>
          <Stack gap="xs">
            <Radio value={BOARD_IS_ROUTER} label="The Pi joins the board's network" />
            <Radio value={PI_IS_ROUTER} label="The board gets its connection from the Pi" />
          </Stack>
        </Radio.Group>
      </Stack>
    ),
    yes: "Turn on",
    onYes: () => onYes(mode),
  });
}

function LooseBoard({ board, locked, full, onAdd, onNetworking, onReset }: { board: UsbBoard; locked: boolean; full: boolean; onAdd: () => void; onNetworking: () => void; onReset: () => void }) {
  const summary = board.probe?.summary;
  const facts = boardFacts(summary);
  return (
    <SectionCard>
      <Stack gap="sm">
        <Group gap="xs">
          <Text fw={600}>{summary?.hostname || `Board ${board.serial}`}</Text>
          <Badge color="gray" variant="light" tt="none">{board.foreign ? "the Pi's own connection" : "not added yet"}</Badge>
        </Group>
        <Text size="xs" c="dimmed">
          {[`serial number ${board.serial}`, ...(facts.length > 0 ? facts : [board.fw && `firmware ${board.fw}`, board.probe?.busy && "asking the board…", board.probe?.error])].filter(Boolean).join(" · ")}
        </Text>
        {board.op && <Text size="sm">{linkLine({ op: board.op } as LinkStatus).text}</Text>}
        {board.opError && <Failed title="The last action failed" error={board.opError} />}
        {board.foreign && <Text size="sm">The Pi uses this board for its own internet connection, so SegAP leaves it alone. If you add it, the Pi loses that connection.</Text>}
        {!board.networking && <Text size="sm">Its USB networking is off, so SegAP can't use it yet.</Text>}
        <Actions>
          {board.networking ? (
            <Button leftSection={<IconPlus size={16} />} onClick={onAdd} disabled={locked || full || !!board.op} variant={board.foreign ? "default" : "filled"}>
              Add
            </Button>
          ) : (
            <Button onClick={onNetworking} disabled={locked || full || !!board.op}>
              Turn on USB networking
            </Button>
          )}
          {board.tty && (
            <Button variant="default" leftSection={<IconKey size={16} />} onClick={onReset} disabled={!!board.op}>
              Set a new board password
            </Button>
          )}
        </Actions>
      </Stack>
    </SectionCard>
  );
}

function Units({ links }: { links: readonly LinkStatus[] }) {
  const units = links.flatMap((l) => (l.board?.units ?? []).map((u) => ({ ...u, link: l.name || l.id })));
  if (units.length === 0) return null;
  return (
    <SectionCard title="HaLow units">
      <EditorTable
        ownPage
        data={units}
        rowKey={(u) => `${u.link}|${u.name}|${u.mac ?? ""}`}
        minWidth={760}
        columns={[
          { key: "name", header: "Unit", render: (u) => <Text size="sm" fw={500}>{u.name}{u.self ? " (this board)" : ""}</Text>, sort: (u) => u.name },
          { key: "ip", header: "Address", render: (u) => (u.ip ? <Mono>{u.ip}</Mono> : DASH) },
          { key: "parent", header: "Connected to", render: (u) => u.parent ?? DASH, sort: (u) => u.parent },
          { key: "rssi", header: "Signal", render: (u) => (u.upRssi === undefined ? DASH : `${u.upRssi} dBm`), sort: (u) => u.upRssi },
          { key: "battery", header: "Battery", render: (u) => (u.battery === undefined ? DASH : `${u.battery} %`), sort: (u) => u.battery },
          { key: "gps", header: "Position", render: (u) => (!u.gps ? DASH : u.gps.state === "fix" ? `found, ${u.gps.sats ?? "?"} satellites` : u.gps.state) },
          { key: "up", header: "Runs for", render: (u) => formatDuration(u.uptimeS), sort: (u) => u.uptimeS },
          { key: "fw", header: "Firmware", render: (u) => u.fw ?? DASH, sort: (u) => u.fw },
        ]}
      />
    </SectionCard>
  );
}

/** Prepares a link for a board that is not plugged in. */
function askSerial(config: PhoneConfig, onNext: (serial: string) => void): void {
  function Ask() {
    const [text, setText] = useState("");
    const serial = normalizeSerial(text);
    const taken = config.usbLinks.some((l) => l.serial === serial);
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!serial || taken) return;
          modals.closeAll();
          onNext(serial);
        }}
      >
        <Stack gap="md">
          <Text size="sm">Plugged-in boards show up on this page by themselves. To prepare one that is not here yet, enter its serial number.</Text>
          <TextInput label="Serial number" description="12 digits and letters A to F, printed on the board or shown on its own page" value={text} onChange={(e) => setText(e.currentTarget.value)} error={text !== "" && (taken ? "This board is added already" : !serial ? "12 digits and letters A to F" : null)} styles={{ input: { fontFamily: "var(--mantine-font-family-monospace)" } }} data-autofocus />
          <Group justify="flex-end">
            <Button type="submit" disabled={!serial || taken}>
              Next
            </Button>
          </Group>
        </Stack>
      </form>
    );
  }
  modals.open({ title: "Add a board that is not plugged in", children: <Ask /> });
}

export default function UsbPage() {
  useWatch();
  const d = useDraft();
  const pending = usePending();
  const troubles = usePlatform().data?.usb ?? [];
  const usb = useQuery({ queryKey: ["usb_status"], queryFn: () => rpc<UsbStatus>("usb_status", {}, ANSWER_MS), refetchInterval: 3000, retry: false });
  const [editing, setEditing] = useState<Editing | null>(null);
  const [refused, setRefused] = useState<string[]>([]);
  const [managing, setManaging] = useState<string | null>(null);
  const [resetting, setResetting] = useState<{ serial: string; id?: string } | null>(null);

  const save = useAction(
    ({ link, reachFrom }: { link: UsbLink; reachFrom: string[] }) => rpc<LinkSaved>("usb_link_save", { link, reachFrom }, BOARD_MS),
    (r) => {
      setRefused(r.ok ? [] : (r.problems ?? []).map((p) => plain(p.message)));
      if (r.ok) setEditing(null);
    },
  );
  const remove = useAction((id: string) => rpc<LinkSaved>("usb_link_delete", { id }, BOARD_MS).then((r) => {
    if (!r.ok) throw new Error((r.problems ?? []).map((p) => p.message).join(" ") || "The Pi refused it.");
  }));
  const direction = useAction((p: { id: string; mode: string }) => rpc("usb_direction", p, BOARD_MS));
  const move = useAction((id: string) => rpc("usb_move_subnet", { id }, BOARD_MS));
  const networking = useAction((p: { serial: string; mode: string }) => rpc("usb_enable_networking", p, BOARD_MS));

  const config = d.stored;
  const st = usb.data;
  if (!config || !st) {
    const error = d.loadError ?? usb.error;
    return error ? <InfoAlert color="red" title="The page can't be loaded">{error.message}</InfoAlert> : <Loading />;
  }
  // a link is stored at once with the settings the Pi has: unsaved changes would be overtaken by it
  const locked = d.dirty || d.saving || pending !== null;
  const full = config.usbLinks.length >= MAX_USB_LINKS;
  const statusOf = (id: string) => st.links.find((l) => l.id === id);
  const summaryOf = (serial: string): BoardSummary | undefined => st.boards.find((b) => b.serial === serial)?.probe?.summary;
  const edit = (link: UsbLink, isNew: boolean, summary?: BoardSummary) => {
    setRefused([]);
    save.reset();
    setEditing({ link, isNew, subnets: summary?.lanSubnets ?? [] });
  };
  const add = (b: UsbBoard) => {
    const link = suggestUsbLink(config, b.serial, summaryOf(b.serial)?.hostname || `Board ${b.serial.slice(-4)}`);
    const go = () => edit({ ...link, internetSource: true }, true, summaryOf(b.serial));
    if (!b.foreign) return go();
    ask({ title: "Use the Pi's own connection?", text: "The Pi gets its internet through this board now and loses that connection when SegAP takes it over. If the Pi has no other way to the network, you can't reach this page any more.", yes: "Go on", danger: true, onYes: go });
  };
  const loose = st.boards.filter((b) => !b.linkId);
  const error = remove.error ?? direction.error ?? move.error ?? networking.error;

  return (
    <>
      <PageTitle text="HaLow boards that are plugged into the Pi. HaLow is a Wi-Fi for long distances.">USB</PageTitle>
      <Port />
      <Warnings title="USB devices that don't work as they should" texts={troubles.map((t) => plain(t.text))} />
      {locked && (
        <Alert color="blue" variant="light" icon={<IconAlertTriangle size={18} />}>
          <Text size="sm">{pending || d.saving ? "Boards can be changed again when the last change of the settings is settled." : `Boards can be changed after "${SAVE_LABEL}" or "Discard".`}</Text>
        </Alert>
      )}
      {!st.running && <InfoAlert>SegAP is stopped, so the boards are not used now. You can still add and change them.</InfoAlert>}
      <Failed title="That did not work" error={error} />
      {config.usbLinks.map((l) => (
        <LinkCard
          key={l.id}
          link={l}
          status={statusOf(l.id)}
          locked={locked}
          onEdit={() => edit(readUsbLink(l), false, statusOf(l.id)?.board?.summary)}
          onManage={() => setManaging(l.id)}
          onReset={() => setResetting({ serial: l.serial, id: l.id })}
          run={{
            direction: (id, mode) => direction.mutate({ id, mode }),
            move: (id) => move.mutate(id),
            remove: (id) => remove.mutate(id),
            busy: direction.isPending || move.isPending || remove.isPending,
          }}
        />
      ))}
      {loose.map((b) => (
        <LooseBoard
          key={b.serial}
          board={b}
          locked={locked}
          full={full}
          onAdd={() => add(b)}
          onNetworking={() => askNetworking(b, (mode) => networking.mutate({ serial: b.serial, mode }))}
          onReset={() => setResetting({ serial: b.serial })}
        />
      ))}
      {config.usbLinks.length + loose.length === 0 && (
        <SectionCard>
          <Empty title="No HaLow board">Plug a board into a USB port of the Pi, best through a hub with its own power supply. It shows up here by itself.</Empty>
        </SectionCard>
      )}
      <Group>
        <Button variant="default" leftSection={<IconPlus size={16} />} disabled={locked || full} onClick={() => askSerial(config, (serial) => edit(suggestUsbLink(config, serial, `Board ${serial.slice(-4)}`), true))}>
          Add a board that is not plugged in
        </Button>
        {full && <Hint>At most {MAX_USB_LINKS} boards.</Hint>}
      </Group>
      <Units links={st.links} />

      <Drawer opened={editing !== null} onClose={() => setEditing(null)} position="right" size="lg" title={editing?.isNew ? "Add a board" : (editing?.link.name ?? "")}>
        {editing && (
          <Stack gap="sm">
            <Failed title="Not saved" error={save.error} />
            <LinkForm
              key={editing.link.id + String(editing.isNew)}
              config={config}
              initial={editing.link}
              isNew={editing.isNew}
              readOnly={false}
              router
              noun="Pi"
              ownPage
              problems={refused}
              saving={save.isPending}
              boardSubnets={editing.subnets}
              onCancel={() => setEditing(null)}
              onSave={(c) => {
                const link = c.usbLinks.find((l) => l.id === editing.link.id)!;
                save.mutate({ link, reachFrom: c.groups.filter((g) => g.canReach.includes(link.id)).map((g) => g.id) });
              }}
            />
            <Hint>This takes effect at once, without "{SAVE_LABEL}".</Hint>
          </Stack>
        )}
      </Drawer>
      <BoardDrawer link={config.usbLinks.find((l) => l.id === managing) ?? null} status={managing ? statusOf(managing) : undefined} onClose={() => setManaging(null)} />
      <PasswordReset board={resetting} onClose={() => setResetting(null)} />
    </>
  );
}

