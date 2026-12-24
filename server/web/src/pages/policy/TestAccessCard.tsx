/*
 * "Test access": can this reach that on this port (POST /policy/test)? The answer: allowed, denied, or left to the
 * networks' own settings; the rule that decides; why, in words; and which devices (or the tailnet's policy)
 * enforce it. With unsaved edits it tests the draft.
 */
import { Alert, Badge, Button, Grid, Group, List, Stack, Text, TextInput } from "@mantine/core";
import { IconPlayerPlay } from "@tabler/icons-react";
import type { Policy, PolicyTargetOption, PolicyTestResult } from "@segap/shared";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../api/client";
import { SectionCard } from "../../components/common";
import { testPortProblem } from "../../lib/policy";
import { TargetPicker } from "./TargetPicker";

const DECISION: Record<PolicyTestResult["decision"], { text: string; color: string }> = {
  allow: { text: "Allowed", color: "teal" },
  deny: { text: "Denied", color: "red" },
  settings: { text: "The networks' settings decide", color: "gray" },
};

export function TestAccessCard({
  draft,
  dirty,
  options,
  optionsByValue,
  sets,
  onRule,
}: {
  draft: Policy;
  /** The draft differs from the saved policy: test the draft. */
  dirty: boolean;
  options: PolicyTargetOption[];
  optionsByValue: Map<string, PolicyTargetOption>;
  sets: string[];
  /** The deciding rule's id (the rules table marks it), or null. */
  onRule: (id: string | null) => void;
}) {
  const [src, setSrc] = useState<string[]>([]);
  const [dst, setDst] = useState<string[]>([]);
  const [port, setPort] = useState("*");
  const portError = port.trim() === "" ? null : testPortProblem(port.trim().toLowerCase());
  const test = useMutation({
    mutationFn: () =>
      api.post<PolicyTestResult>("/policy/test", { src: src[0], dst: dst[0], port: port.trim().toLowerCase() || "*", ...(dirty ? { policy: draft } : {}) }),
    onSuccess: (r) => onRule(r.rule?.id ?? null),
  });
  const r = test.data;
  const ruleIndex = r?.rule ? draft.rules.findIndex((x) => x.id === r.rule!.id) : -1;
  return (
    <SectionCard title="Test access">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (src.length && dst.length && !portError) test.mutate();
        }}
      >
        <Stack gap="sm">
          <Text size="xs" c="dimmed">
            Can something reach something else? {dirty ? "This tests your draft, with its unsaved edits." : "This tests the saved policy."}
          </Text>
          <Grid gap="sm" align="flex-end">
            <Grid.Col span={{ base: 12, md: 5 }}>
              <TargetPicker
                label="From"
                value={src}
                onChange={(v) => setSrc(v.slice(-1))}
                options={options}
                optionsByValue={optionsByValue}
                sets={sets}
                maxTags={1}
                placeholder="Kids, a device, a tailnet user…"
              />
            </Grid.Col>
            <Grid.Col span={{ base: 12, md: 5 }}>
              <TargetPicker
                label="To"
                value={dst}
                onChange={(v) => setDst(v.slice(-1))}
                options={options}
                optionsByValue={optionsByValue}
                sets={sets}
                maxTags={1}
                placeholder="A printer, the internet…"
              />
            </Grid.Col>
            <Grid.Col span={{ base: 12, md: 2 }}>
              <TextInput label="Port" placeholder="tcp:631" value={port} onChange={(e) => setPort(e.currentTarget.value)} error={portError} />
            </Grid.Col>
          </Grid>
          <Group>
            <Button type="submit" variant="light" leftSection={<IconPlayerPlay size={16} />} loading={test.isPending} disabled={!src.length || !dst.length || !!portError}>
              Test
            </Button>
          </Group>
          {r && (
            <Alert color={DECISION[r.decision].color} variant="light" title={<Badge color={DECISION[r.decision].color} variant="filled" tt="none">{DECISION[r.decision].text}</Badge>}>
              <Stack gap={6}>
                {r.rule && (
                  <Text size="sm">
                    Rule {ruleIndex >= 0 ? `${ruleIndex + 1} ` : ""}"{r.rule.name || r.rule.id}"
                  </Text>
                )}
                <Text size="sm">{r.explanation}</Text>
                {r.enforcedBy.length > 0 ? (
                  <>
                    <Text size="sm" fw={500}>
                      Enforced by
                    </Text>
                    <List size="sm" spacing={2}>
                      {r.enforcedBy.map((e) => (
                        <List.Item key={e}>{e}</List.Item>
                      ))}
                    </List>
                  </>
                ) : r.decision !== "settings" ? (
                  <Text size="sm" c="dimmed">
                    No SegAP device or tailnet policy enforces it now.
                  </Text>
                ) : null}
              </Stack>
            </Alert>
          )}
        </Stack>
      </form>
    </SectionCard>
  );
}
