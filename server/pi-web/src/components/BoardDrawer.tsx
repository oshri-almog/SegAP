/* The settings of a HaLow board itself, over its own interface: name, HaLow, its Wi-Fi, password, firmware, login. */
import { Button, Drawer, Group, Modal, PasswordInput, Select, Stack, Switch, Text, TextInput } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Hint, InfoAlert, Loading, SectionCard } from "@web/components/basics";
import { bool, obj, str } from "@web/lib/json";
import type { UsbLink } from "@web/lib/phoneConfig";
import { Problems, SectionLabel, SecretInput } from "@web/pages/devices/config/shared";
import { rpc } from "../api";
import { type BoardForm, boardChanges, boardProblems, readBoard } from "../lib/boardForm";
import { HALOW_MODES, WIFI_MODES, nameOf } from "../lib/boards";
import type { BoardAnswer, BoardSummary, Json, LinkStatus } from "../types";
import { Failed, ask, useAction } from "./parts";

/** The board answers over USB; its Wi-Fi may be slow behind it. */
const BOARD_MS = 30_000;

const choices = (names: Record<string, string>, offered: readonly string[] | undefined, now: string) =>
  [...new Set([...(offered && offered.length > 0 ? offered : Object.keys(names)), now])].filter((x) => x !== "").map((value) => ({ value, label: nameOf(names, value) }));

/** A password that may also be absent: an open network. */
function OpenOrSecret({ label, open, onOpen, value, onChange }: { label: string; open: boolean; onOpen: (open: boolean) => void; value: string; onChange: (v: string) => void }) {
  return (
    <Stack gap="xs">
      <Switch label="No password (everyone can join)" checked={open} onChange={(e) => onOpen(e.currentTarget.checked)} />
      {!open && <SecretInput label={label} value={value} onChange={onChange} readOnly={false} />}
    </Stack>
  );
}

function Settings({ link, config, summary, onDone }: { link: UsbLink; config: Json; summary: BoardSummary | undefined; onDone: () => void }) {
  const before = readBoard(config);
  const [f, setF] = useState<BoardForm>(before);
  const [tried, setTried] = useState(false);
  const set = (patch: Partial<BoardForm>) => setF({ ...f, ...patch });
  const save = useAction((changes: Json) => rpc<Json>("board_set", { id: link.id, changes }, BOARD_MS), onDone);
  const changes = boardChanges(before, f);
  const problems = boardProblems(before, f);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (problems.length > 0) return;
    ask({
      title: "Save to the board?",
      text: "The board restarts to use the new settings, about 15 seconds. This does not go back by itself: with a wrong HaLow setting the units behind it stay away until it is corrected here.",
      yes: "Save",
      onYes: () => save.mutate(changes),
    });
  };
  return (
    <form onSubmit={submit}>
      <Stack gap="sm">
        {tried && <Problems problems={problems} />}
        <Failed title="The board did not take it" error={save.error} />
        <TextInput label="Name of the board" value={f.hostname} onChange={(e) => set({ hostname: e.currentTarget.value })} />
        <SectionLabel>HaLow</SectionLabel>
        <Select label="What it does" data={choices(HALOW_MODES, summary?.halowModes, f.halowMode)} value={f.halowMode} onChange={(v) => set({ halowMode: v ?? "off" })} allowDeselect={false} />
        {f.halowMode !== "off" && (
          <>
            <TextInput label="HaLow name" value={f.halowSsid} onChange={(e) => set({ halowSsid: e.currentTarget.value })} />
            <OpenOrSecret label="HaLow password" open={f.halowOpen} onOpen={(halowOpen) => set({ halowOpen })} value={f.halowPass} onChange={(v) => set({ halowPass: v })} />
            {summary?.regions && summary.regions.length > 0 ? (
              <Select label="Region" description="Must be the one the board is used in." data={[...new Set([...summary.regions, f.region])].filter(Boolean)} value={f.region || null} onChange={(v) => set({ region: v ?? "" })} allowDeselect={false} />
            ) : (
              <TextInput label="Region" description="Must be the one the board is used in, such as EU or US." value={f.region} onChange={(e) => set({ region: e.currentTarget.value.toUpperCase() })} />
            )}
          </>
        )}
        <SectionLabel>The board's own 2.4 GHz Wi-Fi</SectionLabel>
        <Select label="What it does" data={choices(WIFI_MODES, undefined, f.wifiMode)} value={f.wifiMode} onChange={(v) => set({ wifiMode: v ?? "off" })} allowDeselect={false} />
        {(f.wifiMode === "ap" || f.wifiMode === "apsta") && (
          <>
            <TextInput label="Wi-Fi name" value={f.apSsid} onChange={(e) => set({ apSsid: e.currentTarget.value })} />
            <OpenOrSecret label="Wi-Fi password" open={f.apOpen} onOpen={(apOpen) => set({ apOpen })} value={f.apPass} onChange={(v) => set({ apPass: v })} />
          </>
        )}
        <SectionLabel>Password of the board's own page</SectionLabel>
        {summary?.defaultPass && <Text size="sm" c="orange">The board still has its factory password. Set one of your own.</Text>}
        <PasswordInput label="New password" description="Leave it empty to keep the present one. SegAP remembers the new one." value={f.admin} onChange={(e) => set({ admin: e.currentTarget.value })} autoComplete="new-password" />
        {f.admin !== "" && <PasswordInput label="Again" value={f.adminAgain} onChange={(e) => set({ adminAgain: e.currentTarget.value })} autoComplete="new-password" />}
        <Group justify="flex-end">
          <Button type="submit" loading={save.isPending} disabled={Object.keys(changes).length === 0}>
            Save to the board
          </Button>
        </Group>
      </Stack>
    </form>
  );
}

function Firmware({ link }: { link: UsbLink }) {
  const fw = useQuery({ queryKey: ["board_fw", link.id], queryFn: () => rpc<Json>("board_fw", { id: link.id, action: "status" }, BOARD_MS), refetchInterval: 5000, retry: false });
  const check = useAction(() => rpc("board_fw", { id: link.id, action: "check" }, BOARD_MS));
  const install = useAction((version: string) => rpc("board_fw", { id: link.id, action: "install", version }, BOARD_MS));
  const f = fw.data;
  const latest = str(f, "latest");
  const state = str(f, "state");
  const working = state !== null && state !== "" && state !== "idle";
  const newer = bool(f, "newer") === true && !!latest;
  return (
    <SectionCard title="Firmware">
      <Stack gap="sm">
        <Text size="sm">
          Installed: {str(f, "installed") ?? "?"}
          {working ? ` · ${state}…` : latest ? (newer ? ` · version ${latest} is available` : " · up to date") : ""}
        </Text>
        {str(f, "error") && <Failed title="The board says" error={str(f, "error")} />}
        <Failed title="The firmware can't be checked" error={check.error ?? install.error ?? fw.error} />
        <Group gap="xs">
          <Button variant="default" onClick={() => check.mutate()} loading={check.isPending} disabled={working}>
            Look for an update
          </Button>
          {newer && !working && (
            <Button
              loading={install.isPending}
              onClick={() =>
                ask({
                  title: `Install firmware ${latest}?`,
                  text: "The board downloads it from the internet and restarts. What is behind it is cut off for a minute or two. Don't unplug it meanwhile.",
                  yes: "Install",
                  onYes: () => install.mutate(latest),
                })
              }
            >
              Install {latest}
            </Button>
          )}
        </Group>
      </Stack>
    </SectionCard>
  );
}

/** The login SegAP uses for the board. */
function Login({ link, user }: { link: UsbLink; user: string }) {
  const [name, setName] = useState(user);
  const [pass, setPass] = useState("");
  const login = useAction(() => rpc("board_login", { id: link.id, serial: link.serial, user: name, pass, test: true }, BOARD_MS), () => setPass(""));
  return (
    <SectionCard title="SegAP's login for the board">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (pass !== "") login.mutate();
        }}
      >
        <Stack gap="sm">
          <Hint>Only needed when the board's password was changed on the board itself. From the factory it is admin with the password admin.</Hint>
          <TextInput label="User" value={name} onChange={(e) => setName(e.currentTarget.value)} autoComplete="off" />
          <PasswordInput label="Password" value={pass} onChange={(e) => setPass(e.currentTarget.value)} autoComplete="off" />
          <Failed title="Not saved" error={login.error} />
          {login.isSuccess && <InfoAlert color="teal">The login works and is saved.</InfoAlert>}
          <Group justify="flex-end">
            <Button type="submit" variant="default" loading={login.isPending} disabled={pass === ""}>
              Try and save
            </Button>
          </Group>
        </Stack>
      </form>
    </SectionCard>
  );
}

function Board({ link, status, onClose }: { link: UsbLink; status: LinkStatus | undefined; onClose: () => void }) {
  // the answer has masked passwords only; it is read anew each time
  const got = useQuery({ queryKey: ["board", link.id], queryFn: () => rpc<BoardAnswer>("board_get", { id: link.id, what: "config" }, BOARD_MS), gcTime: 0, staleTime: Infinity, retry: false });
  const restart = useAction(() => rpc("board_reboot", { id: link.id }, BOARD_MS), onClose);
  return (
    <Stack gap="md">
      {got.isPending && <Loading label="Asking the board…" />}
      <Failed title="The board's settings can't be read" error={got.error} />
      {got.data && <Settings link={link} config={got.data.data} summary={status?.board?.summary} onDone={onClose} />}
      {got.data && <Firmware link={link} />}
      <Login link={link} user={got.data?.user ?? "admin"} />
      <Failed title="The board did not restart" error={restart.error} />
      <Group justify="flex-end">
        <Button
          variant="light"
          color="red"
          loading={restart.isPending}
          onClick={() => ask({ title: "Restart the board?", text: "What is behind it is cut off for about 15 seconds.", yes: "Restart", onYes: () => restart.mutate() })}
        >
          Restart the board
        </Button>
      </Group>
    </Stack>
  );
}

export function BoardDrawer({ link, status, onClose }: { link: UsbLink | null; status: LinkStatus | undefined; onClose: () => void }) {
  return (
    <Drawer opened={link !== null} onClose={onClose} position="right" size="lg" title={link ? `Board settings: ${obj(status?.board, "summary")?.["hostname"] ?? link.name}` : ""}>
      {link && <Board key={link.id} link={link} status={status} onClose={onClose} />}
    </Drawer>
  );
}

/** A new password for a board's own page, set over the cable: the old one is not needed. */
export function PasswordReset({ board, onClose }: { board: { serial: string; id?: string } | null; onClose: () => void }) {
  return (
    <Modal opened={board !== null} onClose={onClose} title="Set a new board password">
      {board && <ResetForm board={board} onClose={onClose} />}
    </Modal>
  );
}

function ResetForm({ board, onClose }: { board: { serial: string; id?: string }; onClose: () => void }) {
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [tried, setTried] = useState(false);
  const reset = useAction(() => rpc("board_password_reset", { ...(board.id ? { id: board.id } : {}), serial: board.serial, password }, 60_000), onClose);
  const problem = !/^[ -~]{4,63}$/.test(password) ? "4 to 63 English letters, digits and signs" : password !== again ? "The two passwords are not the same" : null;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setTried(true);
        if (!problem) reset.mutate();
      }}
    >
      <Stack gap="sm">
        <Text size="sm">It is set over the USB cable, so the old password is not needed. The board restarts, about 15 seconds. SegAP remembers the new password.</Text>
        <PasswordInput label="New password" value={password} onChange={(e) => setPassword(e.currentTarget.value)} autoComplete="new-password" data-autofocus />
        <PasswordInput label="Again" value={again} onChange={(e) => setAgain(e.currentTarget.value)} autoComplete="new-password" error={tried ? problem : null} />
        <Failed title="Not set" error={reset.error} />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={reset.isPending}>
            Set it
          </Button>
        </Group>
      </Stack>
    </form>
  );
}
