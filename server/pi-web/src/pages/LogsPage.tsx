/* Logs: what SegAP wrote down, to search, filter and sort, and to save as a file. */
import { Box, Button, Divider, Group, SegmentedControl, Select, Stack, Switch, Text, TextInput } from "@mantine/core";
import { IconDownload, IconRefresh, IconSearch } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Empty, Loading, SectionCard, downloadText } from "@web/components/basics";
import { rpc } from "../api";
import { Failed, PageTitle } from "../components/parts";
import { type LogEntry, findEntries, parseLog } from "../lib/logs";

const BEFORE = "Before the last restart";

export default function LogsPage() {
  const [count, setCount] = useState("200");
  const [follow, setFollow] = useState(false);
  const [query, setQuery] = useState("");
  const [problems, setProblems] = useState(false);
  const [first, setFirst] = useState<"new" | "old">("new");
  const log = useQuery({
    queryKey: ["logs", count],
    queryFn: () => rpc<{ lines: string[] | null }>("logs", { lines: Number(count) }, 20_000),
    refetchInterval: follow ? 5000 : false,
    placeholderData: (old) => old,
    retry: false,
  });
  // what SegAP kept on the card, because this system forgets its log at a restart
  const old = useQuery({
    queryKey: ["logs_before", count],
    queryFn: () => rpc<{ lines: string[] | null }>("logs_before", { lines: Number(count) }, 20_000),
    placeholderData: (before) => before,
    retry: false,
  });
  const entries = useMemo(() => parseLog(log.data?.lines ?? []), [log.data]);
  const oldEntries = useMemo(() => parseLog(old.data?.lines ?? []), [old.data]);
  const total = entries.length + oldEntries.length;
  const inOrder = (list: LogEntry[]) => (first === "new" ? [...list].reverse() : list);
  const found = findEntries(entries, query, problems);
  const oldFound = findEntries(oldEntries, query, problems);
  const matching = found.length + oldFound.length;
  const refresh = () => Promise.all([log.refetch(), old.refetch()]);
  const save = () => {
    const before = old.data?.lines ?? [];
    const lines = [...before, ...(before.length > 0 ? [`---- ${BEFORE} / after it ----`] : []), ...(log.data?.lines ?? [])];
    downloadText(`segap-log-${new Date().toISOString().slice(0, 10)}.txt`, `${lines.join("\n")}\n`);
  };
  const lines = (list: LogEntry[]) =>
    inOrder(list).map((e, i) => (
      <div key={i} style={e.problem ? { color: "var(--mantine-color-orange-text)" } : undefined}>
        <Text span inherit c="dimmed">
          {e.time}
        </Text>{" "}
        {e.text}
      </div>
    ));
  const divider = oldFound.length > 0 && <Divider my="xs" label={first === "new" ? BEFORE : "After the last restart"} labelPosition="left" />;
  return (
    <>
      <PageTitle text="What SegAP did. Useful when something does not work, or when you ask for help. Passwords are never in it; names and addresses of your devices can be.">Logs</PageTitle>
      <SectionCard>
        <Stack gap="sm">
          <Group gap="sm" align="flex-end">
            <TextInput aria-label="Search" placeholder="Search" leftSection={<IconSearch size={16} />} value={query} onChange={(e) => setQuery(e.currentTarget.value)} w={{ base: "100%", xs: 240 }} />
            <Select aria-label="Number of lines" data={["100", "200", "500", "1000"].map((v) => ({ value: v, label: `Last ${v} lines` }))} value={count} onChange={(v) => v && setCount(v)} allowDeselect={false} w={160} />
            <SegmentedControl aria-label="Order" value={first} onChange={(v) => setFirst(v as "new" | "old")} data={[{ value: "new", label: "Newest first" }, { value: "old", label: "Oldest first" }]} />
          </Group>
          <Group gap="lg" align="flex-start">
            <Switch label="Only problems" checked={problems} onChange={(e) => setProblems(e.currentTarget.checked)} />
            <Switch label="Follow" description="Reads it again every 5 seconds" checked={follow} onChange={(e) => setFollow(e.currentTarget.checked)} />
          </Group>
          <Group gap="xs">
            <Button variant="default" leftSection={<IconRefresh size={16} />} onClick={() => void refresh()} loading={log.isFetching && !follow}>
              Refresh
            </Button>
            <Button variant="default" leftSection={<IconDownload size={16} />} onClick={save} disabled={total === 0}>
              Save as a file
            </Button>
          </Group>
          <Failed title="The log can't be read" error={log.error ?? old.error} />
          {log.isPending ? (
            <Loading />
          ) : (
            <>
              <Text size="sm" c="dimmed" role="status">
                {matching === total ? `${total} lines` : `${matching} of ${total} lines`}
              </Text>
              {matching === 0 ? (
                <Empty title={total === 0 ? "The log is empty" : "Nothing found"} />
              ) : (
                <Box className="segap-log" role="log" aria-label="Log">
                  {first === "new" ? lines(found) : lines(oldFound)}
                  {divider}
                  {first === "new" ? lines(oldFound) : lines(found)}
                </Box>
              )}
            </>
          )}
        </Stack>
      </SectionCard>
    </>
  );
}
