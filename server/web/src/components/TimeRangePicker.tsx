/* Preset time windows (1 h, 24 h, 7 days, 30 days) or a custom from/to. */
import { Group, SegmentedControl } from "@mantine/core";
import { DateTimePicker } from "@mantine/dates";
import dayjs from "dayjs";
import { type RangePreset, type TimeRange, resolveRange } from "../lib/timeRange";

const LABELS: Record<RangePreset, string> = { "1h": "1 h", "24h": "24 h", "7d": "7 days", "30d": "30 days", custom: "Custom" };
const ALL: RangePreset[] = ["1h", "24h", "7d", "30d", "custom"];

export function TimeRangePicker({
  value,
  onChange,
  presets = ALL,
}: {
  value: TimeRange;
  onChange: (r: TimeRange) => void;
  presets?: RangePreset[];
}) {
  return (
    <Group gap="sm" align="flex-end" wrap="wrap">
      <SegmentedControl
        size="xs"
        data={presets.map((p) => ({ value: p, label: LABELS[p] }))}
        value={value.preset}
        onChange={(v) => {
          const preset = v as RangePreset;
          if (preset === "custom") {
            const r = resolveRange(value);
            onChange({ preset, from: r.from, to: r.to });
          } else onChange({ preset });
        }}
      />
      {value.preset === "custom" && (
        <>
          <DateTimePicker
            size="xs"
            label="From"
            value={value.from !== undefined ? new Date(value.from) : null}
            onChange={(v) => onChange({ ...value, from: v ? dayjs(v).valueOf() : undefined })}
            maxDate={new Date()}
            w={190}
          />
          <DateTimePicker
            size="xs"
            label="To"
            value={value.to !== undefined ? new Date(value.to) : null}
            onChange={(v) => onChange({ ...value, to: v ? dayjs(v).valueOf() : undefined })}
            w={190}
          />
        </>
      )}
    </Group>
  );
}
