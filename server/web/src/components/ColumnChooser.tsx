/*
 * Which of a table's columns are shown: a "Columns" button with a checkbox per column, kept in this browser
 * (localStorage) per table. The columns keep the table's own order.
 */
import { Button, Checkbox, Divider, Popover, ScrollArea, Stack, Text } from "@mantine/core";
import { IconColumns3 } from "@tabler/icons-react";
import { useState } from "react";

export interface ColumnChoice {
  key: string;
  label: string;
}

function readStored(storageKey: string): unknown {
  try {
    const raw = window.localStorage.getItem(storageKey);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null; // storage blocked, or not JSON
  }
}

/**
 * The shown columns of a table (keys in [all]'s order): as saved in this browser under [storageKey], else
 * [defaults]. Saved keys that no longer exist are dropped; a saved list left with none falls back to [defaults].
 */
export function useColumnChoice(storageKey: string, all: readonly string[], defaults: readonly string[]) {
  const fallback = () => all.filter((k) => defaults.includes(k));
  const [visible, setVisible] = useState<string[]>(() => {
    const saved = readStored(storageKey);
    if (Array.isArray(saved)) {
      const keep = all.filter((k) => saved.includes(k));
      if (keep.length > 0) return keep;
    }
    return fallback();
  });
  const save = (keys: readonly string[]) => {
    const ordered = all.filter((k) => keys.includes(k));
    setVisible(ordered);
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(ordered));
    } catch {
      // storage blocked: the choice lasts until the page is reloaded
    }
  };
  const reset = () => {
    setVisible(fallback());
    try {
      window.localStorage.removeItem(storageKey);
    } catch {
      // as above
    }
  };
  return { visible, save, reset };
}

/** The "Columns" button. At least one column stays shown. */
export function ColumnChooser({ columns, visible, onChange, onReset }: { columns: ColumnChoice[]; visible: readonly string[]; onChange: (keys: string[]) => void; onReset: () => void }) {
  return (
    <Popover position="bottom-end" shadow="md" width={240} withinPortal trapFocus>
      <Popover.Target>
        <Button size="xs" variant="default" leftSection={<IconColumns3 size={14} />}>
          Columns
        </Button>
      </Popover.Target>
      <Popover.Dropdown aria-label="Columns">
        <Stack gap={6}>
          <Text size="xs" c="dimmed">
            Show these columns
          </Text>
          <ScrollArea.Autosize mah={340} type="auto" offsetScrollbars>
            <Stack gap={6}>
              {columns.map((c) => {
                const on = visible.includes(c.key);
                return (
                  <Checkbox
                    key={c.key}
                    size="xs"
                    label={c.label}
                    checked={on}
                    disabled={on && visible.length === 1}
                    onChange={(e) => onChange(e.currentTarget.checked ? [...visible, c.key] : visible.filter((k) => k !== c.key))}
                  />
                );
              })}
            </Stack>
          </ScrollArea.Autosize>
          <Divider />
          <Button size="compact-xs" variant="subtle" onClick={onReset}>
            Default columns
          </Button>
        </Stack>
      </Popover.Dropdown>
    </Popover>
  );
}
