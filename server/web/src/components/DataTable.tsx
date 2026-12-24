/*
 * A dense, sortable table: click a column header to sort (again to reverse). Empty values always sort last.
 * Columns with a `filter` get an Excel-like filter in their header: a checkbox list of the values the column
 * shows (lib/tableFilter.ts).
 */
import { ActionIcon, Anchor, Box, Button, Checkbox, Divider, Group, Popover, ScrollArea, Stack, Table, Text, TextInput, UnstyledButton } from "@mantine/core";
import { IconChevronDown, IconChevronUp, IconFilter, IconFilterFilled, IconFilterOff, IconSearch, IconSelector } from "@tabler/icons-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { type SortDir, type SortValue, matchesQuery, sortRows } from "../lib/sort";
import {
  type ColumnFilter,
  type FilterGetters,
  type FilterOption,
  type Filters,
  type FilterValue,
  activeFilters,
  applyFilters,
  filterOptions,
  isChecked,
  makeFilter,
} from "../lib/tableFilter";

export interface Column<T> {
  key: string;
  header: ReactNode;
  render: (row: T) => ReactNode;
  /** Makes the column sortable. */
  sort?: (row: T) => SortValue;
  align?: "left" | "right" | "center";
  width?: number | string;
  /** Hidden on narrow screens. */
  wide?: boolean;
  /** Its name as plain text (filter button, column chooser); default: the header when it is a string. */
  label?: string;
  /** An Excel-like filter on this column: the text(s) the row shows in it (empty: "(Blank)"). */
  filter?: (row: T) => FilterValue;
  /** The filter lists these values first, in this order (e.g. Online before Offline). */
  filterOrder?: readonly string[];
}

export interface DataTableProps<T> {
  data: readonly T[];
  columns: Column<T>[];
  rowKey: (row: T) => string;
  initialSort?: { key: string; dir: SortDir };
  onRowClick?: (row: T) => void;
  empty?: ReactNode;
  minWidth?: number;
  rowStyle?: (row: T) => React.CSSProperties | undefined;
  stickyHeader?: boolean;
  /** What the rows are, for "Showing 3 of 35 machines" while a column filter is on. */
  itemsName?: string;
}

/** A column's name as plain text. */
export function columnLabel<T>(c: Pick<Column<T>, "key" | "label" | "header">): string {
  return c.label ?? (typeof c.header === "string" ? c.header : c.key);
}

export function DataTable<T>({ data, columns, rowKey, initialSort, onRowClick, empty, minWidth = 600, rowStyle, stickyHeader, itemsName = "rows" }: DataTableProps<T>) {
  const [sort, setSort] = useState<{ key: string; dir: SortDir } | null>(initialSort ?? null);
  const [filters, setFilters] = useState<Filters>({});

  const getters = useMemo<FilterGetters<T>>(
    () => Object.fromEntries(columns.filter((c) => c.filter).map((c) => [c.key, c.filter!])),
    [columns],
  );
  // a column that is no longer shown takes its filter with it
  useEffect(() => {
    const stale = Object.keys(filters).filter((k) => !getters[k]);
    if (stale.length > 0) setFilters((f) => Object.fromEntries(Object.entries(f).filter(([k]) => !stale.includes(k))));
  }, [filters, getters]);
  const filterCount = activeFilters(filters, getters).length;
  const filtered = useMemo(() => applyFilters(data, filters, getters), [data, filters, getters]);

  const sorted = useMemo(() => {
    if (!sort) return filtered;
    const col = columns.find((c) => c.key === sort.key);
    if (!col?.sort) return filtered;
    return sortRows(filtered, col.sort, sort.dir);
  }, [filtered, columns, sort]);

  const toggle = (key: string) => {
    setSort((s) => (s?.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" }));
  };
  const setFilter = (key: string, f: ColumnFilter | null) => {
    setFilters((all) => {
      const next = { ...all };
      if (f) next[key] = f;
      else delete next[key];
      return next;
    });
  };

  if (data.length === 0 && empty) return <>{empty}</>;

  const clear = (
    <Anchor component="button" type="button" size="xs" onClick={() => setFilters({})}>
      Clear filters
    </Anchor>
  );
  return (
    <Stack gap={4}>
      {filterCount > 0 && (
        <Group gap="xs">
          <Text size="xs" c="dimmed">
            Showing {sorted.length} of {data.length} {itemsName} ({filterCount === 1 ? "1 column filter" : `${filterCount} column filters`})
          </Text>
          {clear}
        </Group>
      )}
      <Table.ScrollContainer minWidth={minWidth}>
        <Table highlightOnHover verticalSpacing={6} horizontalSpacing="sm" fz="sm" stickyHeader={stickyHeader} striped={false}>
          <Table.Thead>
            <Table.Tr>
              {columns.map((c) => {
                const title = (
                  <Text fw={600} size="sm" style={{ whiteSpace: "nowrap" }}>
                    {c.header}
                  </Text>
                );
                const head = c.sort ? (
                  <UnstyledButton onClick={() => toggle(c.key)} style={c.filter ? undefined : { width: "100%" }}>
                    <Group gap={4} wrap="nowrap" justify={c.align === "right" && !c.filter ? "flex-end" : "flex-start"}>
                      {title}
                      <Box c="dimmed" style={{ display: "flex" }}>
                        {sort?.key === c.key ? (
                          sort.dir === "asc" ? <IconChevronUp size={14} /> : <IconChevronDown size={14} />
                        ) : (
                          <IconSelector size={14} />
                        )}
                      </Box>
                    </Group>
                  </UnstyledButton>
                ) : (
                  title
                );
                return (
                  <Table.Th key={c.key} style={{ width: c.width, textAlign: c.align }} visibleFrom={c.wide ? "md" : undefined}>
                    {c.filter ? (
                      <Group gap={2} wrap="nowrap" justify={c.align === "right" ? "flex-end" : "flex-start"}>
                        {head}
                        <FilterButton
                          label={columnLabel(c)}
                          filter={filters[c.key]}
                          options={() => filterOptions(data, c.key, filters, getters, c.filterOrder)}
                          onChange={(f) => setFilter(c.key, f)}
                        />
                      </Group>
                    ) : (
                      head
                    )}
                  </Table.Th>
                );
              })}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {sorted.map((row) => (
              <Table.Tr
                key={rowKey(row)}
                onClick={onRowClick ? () => onRowClick(row) : undefined}
                style={{ cursor: onRowClick ? "pointer" : undefined, ...rowStyle?.(row) }}
              >
                {columns.map((c) => (
                  <Table.Td key={c.key} style={{ textAlign: c.align }} visibleFrom={c.wide ? "md" : undefined}>
                    {c.render(row)}
                  </Table.Td>
                ))}
              </Table.Tr>
            ))}
            {sorted.length === 0 && filterCount > 0 && (
              <Table.Tr>
                <Table.Td colSpan={columns.length}>
                  <Group gap="xs" justify="center" py="sm">
                    <Text size="sm" c="dimmed">
                      Nothing matches the column filters.
                    </Text>
                    {clear}
                  </Group>
                </Table.Td>
              </Table.Tr>
            )}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
    </Stack>
  );
}

/** A column's filter: its button in the header, and the checkbox list it opens. */
function FilterButton({
  label,
  filter,
  options,
  onChange,
}: {
  label: string;
  filter: ColumnFilter | undefined;
  /** Computed only while the list is open. */
  options: () => FilterOption[];
  onChange: (f: ColumnFilter | null) => void;
}) {
  const [opened, setOpened] = useState(false);
  return (
    <Popover opened={opened} onChange={setOpened} position="bottom-start" shadow="md" width={290} trapFocus withinPortal>
      <Popover.Target>
        <ActionIcon
          size="sm"
          variant={filter ? "light" : "subtle"}
          color={filter ? "blue" : "gray"}
          aria-label={filter ? `Filter ${label} (on)` : `Filter ${label}`}
          onClick={() => setOpened((o) => !o)}
        >
          {filter ? <IconFilterFilled size={14} /> : <IconFilter size={14} />}
        </ActionIcon>
      </Popover.Target>
      <Popover.Dropdown aria-label={`Filter ${label}`}>
        {opened && <FilterList label={label} options={options()} filter={filter} onChange={onChange} />}
      </Popover.Dropdown>
    </Popover>
  );
}

function FilterList({ label, options, filter, onChange }: { label: string; options: FilterOption[]; filter: ColumnFilter | undefined; onChange: (f: ColumnFilter | null) => void }) {
  const [query, setQuery] = useState("");
  // the values offered now, and any the filter lists that other filters hide at the moment (kept as they are)
  const all = [...new Set([...options.map((o) => o.value), ...(filter?.values ?? [])])];
  const checked = new Set(all.filter((v) => isChecked(filter, v)));
  const shown = options.filter((o) => matchesQuery(query, o.label));
  const shownChecked = shown.filter((o) => checked.has(o.value)).length;
  const allShown = shown.length > 0 && shownChecked === shown.length;
  const commit = (next: Set<string>) => onChange(makeFilter(all, next));
  const toggle = (v: string) => {
    const next = new Set(checked);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    commit(next);
  };
  const toggleShown = () => {
    const next = new Set(checked);
    for (const o of shown) {
      if (allShown) next.delete(o.value);
      else next.add(o.value);
    }
    commit(next);
  };
  return (
    <Stack gap={6}>
      <TextInput
        size="xs"
        placeholder="Search"
        aria-label={`Search the ${label} values`}
        leftSection={<IconSearch size={12} />}
        value={query}
        onChange={(e) => setQuery(e.currentTarget.value)}
        data-autofocus
      />
      <Checkbox
        size="xs"
        label={query.trim() ? "Select all results" : "Select all"}
        checked={allShown}
        indeterminate={shownChecked > 0 && !allShown}
        disabled={shown.length === 0}
        onChange={toggleShown}
      />
      <Divider />
      <ScrollArea.Autosize mah={280} type="auto" offsetScrollbars>
        <Stack gap={4}>
          {shown.map((o) => (
            <Group key={o.value} justify="space-between" wrap="nowrap" gap={6}>
              <Checkbox
                size="xs"
                label={o.label}
                checked={checked.has(o.value)}
                onChange={() => toggle(o.value)}
                styles={{ label: { wordBreak: "break-word" }, body: { alignItems: "flex-start" } }}
              />
              <Group gap={6} wrap="nowrap">
                <Text size="xs" c="dimmed">
                  {o.count}
                </Text>
                <Anchor component="button" type="button" size="xs" aria-label={`Only ${o.label}`} onClick={() => commit(new Set([o.value]))}>
                  Only
                </Anchor>
              </Group>
            </Group>
          ))}
          {shown.length === 0 && (
            <Text size="xs" c="dimmed">
              No values
            </Text>
          )}
        </Stack>
      </ScrollArea.Autosize>
      <Divider />
      <Button size="compact-xs" variant="subtle" color="gray" leftSection={<IconFilterOff size={12} />} disabled={!filter} onClick={() => onChange(null)}>
        Clear filter
      </Button>
    </Stack>
  );
}
