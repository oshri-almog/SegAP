/* What to do with the passwords of SegAP's two accounts on a Linux board: leave, generate, or type one. */
import { Box, Group, PasswordInput, SegmentedControl, Stack, Text } from "@mantine/core";
import { LINUX_USERS, linuxPasswordProblem, type LinuxUser } from "@segap/shared";
import type { ReactNode } from "react";
import { type ChoiceForm, type ChoiceMode, LINUX_USER_USE } from "../lib/linuxUsers";

const MODES: { value: ChoiceMode; label: string }[] = [
  { value: "keep", label: "Leave as it is" },
  { value: "generate", label: "Generate" },
  { value: "typed", label: "Type" },
];

export function LinuxPasswordFields({ value, onChange, min, users = LINUX_USERS, typedNote }: {
  value: ChoiceForm;
  onChange: (v: ChoiceForm) => void;
  /** The least characters of a typed password. */
  min: number;
  users?: readonly LinuxUser[];
  /** Shown under a typed password. */
  typedNote?: ReactNode;
}) {
  return (
    <Stack gap="sm">
      {users.map((u) => {
        const { mode, password } = value[u];
        const set = (over: Partial<ChoiceForm[LinuxUser]>) => onChange({ ...value, [u]: { mode, password, ...over } });
        return (
          <Stack key={u} gap={6}>
            <Group justify="space-between" gap={6} wrap="wrap">
              <Box>
                <Text size="sm" fw={600} ff="monospace">{u}</Text>
                <Text size="xs" c="dimmed">{LINUX_USER_USE[u]}</Text>
              </Box>
              <SegmentedControl size="xs" aria-label={u} data={users.length > 1 ? MODES : MODES.filter((x) => x.value !== "keep")} value={mode} onChange={(m) => set({ mode: m as ChoiceMode, password: "" })} />
            </Group>
            {mode === "typed" && (
              <>
                <PasswordInput
                  label={`New password for ${u}`}
                  description={`${min} to 128 English letters, digits and signs`}
                  value={password}
                  onChange={(e) => set({ password: e.currentTarget.value })}
                  error={password ? linuxPasswordProblem(password, min) : null}
                  autoComplete="new-password"
                />
                {typedNote}
              </>
            )}
          </Stack>
        );
      })}
    </Stack>
  );
}
