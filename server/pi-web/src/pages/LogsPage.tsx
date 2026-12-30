/* Logs: what SegAP wrote down, to search, filter and sort, and to save as a file. */
import { Box, Button, Group, SegmentedControl, Select, Stack, Switch, Text, TextInput } from "@mantine/core";
import { IconDownload, IconRefresh, IconSearch } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Empty, Loading, SectionCard, downloadText } from "@web/components/basics";
import { rpc } from "../api";
import { Failed, PageTitle } from "../components/parts";
import { findEntries, parseLog } from "../lib/logs";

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
  const entries = useMemo(() => parseLog(log.data?.lines ?? []), [log.data]);
  const found = findEntries(entries, query, problems);
  const shown = first === "new" ? [...found].reverse() : found;
  const save = () => downloadText(`segap-log-${new Date().toISOString().slice(0, 10)}.txt`, `${(log.data?.lines ?? []).join("\n")}\n`);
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
            <Button variant="default" leftSection={<IconRefresh size={16} />} onClick={() => void log.refetch()} loading={log.isFetching && !follow}>
              Refresh
            </Button>
            <Button variant="default" leftSection={<IconDownload size={16} />} onClick={save} disabled={entries.length === 0}>
              Save as a file
            </Button>
          </Group>
          <Failed title="The log can't be read" error={log.error} />
          {log.isPending ? (
            <Loading />
          ) : (
            <>
              <Text size="sm" c="dimmed" role="status">
                {found.length === entries.length ? `${entries.length} lines` : `${found.length} of ${entries.length} lines`}
              </Text>
              {shown.length === 0 ? (
                <Empty title={entries.length === 0 ? "The log is empty" : "Nothing found"} />
              ) : (
                <Box className="segap-log" role="log" aria-label="Log">
                  {shown.map((e, i) => (
                    <div key={i} style={e.problem ? { color: "var(--mantine-color-orange-text)" } : undefined}>
                      <Text span inherit c="dimmed">
                        {e.time}
                      </Text>{" "}
                      {e.text}
                    </div>
                  ))}
                </Box>
              )}
            </>
          )}
        </Stack>
      </SectionCard>
    </>
  );
}
