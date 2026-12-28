/*
 * The list of an editor. In the server's app it is the plain DataTable; on the device's own page (ownPage) a narrow
 * screen gets a card per row instead, with every column in it, so nothing has to be scrolled sideways.
 */
import { Box, Group, Paper, Stack, Text } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { DataTable, type DataTableProps, columnLabel } from "../../../components/DataTable";
import { KeyValue } from "../../../components/basics";
import { sortRows } from "../../../lib/sort";

/** Narrower than Mantine's "sm" (48em), where the page's menu becomes the bottom bar. */
const NARROW = "(max-width: 47.99em)";

export function EditorTable<T>({ ownPage = false, ...p }: DataTableProps<T> & { ownPage?: boolean }) {
  return ownPage ? <CardsOrTable {...p} /> : <DataTable {...p} />;
}

function CardsOrTable<T>(p: DataTableProps<T>) {
  const narrow = useMediaQuery(NARROW, false, { getInitialValueInEffect: false });
  if (!narrow) return <DataTable {...p} />;
  const { data, columns, rowKey, initialSort, onRowClick, empty } = p;
  if (data.length === 0 && empty) return <>{empty}</>;

  // the switch and the buttons go beside the title, which is the first of the other columns
  const on = columns.find((c) => c.key === "on");
  const actions = columns.find((c) => c.key === "actions");
  const [title, ...rest] = columns.filter((c) => c !== on && c !== actions);
  const sortBy = columns.find((c) => c.key === initialSort?.key)?.sort;
  const rows = sortBy && initialSort ? sortRows(data, sortBy, initialSort.dir) : data;
  return (
    <Stack gap="xs">
      {rows.map((row) => (
        <Paper key={rowKey(row)} withBorder radius="md" p="sm" onClick={onRowClick ? () => onRowClick(row) : undefined} style={{ cursor: onRowClick ? "pointer" : undefined }}>
          <Group justify="space-between" wrap="nowrap" gap="sm" mb={rest.length > 0 ? "xs" : 0}>
            <Group gap="sm" wrap="nowrap" style={{ minWidth: 0 }}>
              {on && <Box onClick={(e) => e.stopPropagation()}>{on.render(row)}</Box>}
              <Box style={{ minWidth: 0 }}>{title?.render(row)}</Box>
            </Group>
            {actions?.render(row)}
          </Group>
          <KeyValue
            labelWidth={90}
            items={rest.map((c) => {
              const value = c.render(row);
              return [columnLabel(c), typeof value === "string" || typeof value === "number" ? value : <Text component="div" size="sm">{value}</Text>];
            })}
          />
        </Paper>
      ))}
    </Stack>
  );
}
