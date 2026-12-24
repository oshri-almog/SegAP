/*
 * One rule of the access policy, in a dialog: its name, allow or deny, from and to (TargetPicker), the ports, a
 * comment, and whether it is on. The rule goes into the draft; nothing reaches a device before Save and Apply.
 */
import { Button, Group, Modal, SegmentedControl, Stack, Switch, TagsInput, Text, TextInput, Textarea } from "@mantine/core";
import type { PolicyRule, PolicyTargetOption } from "@segap/shared";
import { useState } from "react";
import { addPorts } from "../../lib/policy";
import { TargetPicker } from "./TargetPicker";

const PORT_SUGGESTIONS = ["*", "tcp:80", "tcp:443", "tcp:22", "udp:53", "tcp+udp:53", "tcp:631", "tcp:9100", "tcp:554", "udp:5353", "icmp"];

export function RuleEditor({
  rule,
  isNew,
  options,
  optionsByValue,
  sets,
  onClose,
  onDone,
}: {
  rule: PolicyRule;
  isNew: boolean;
  options: PolicyTargetOption[];
  optionsByValue: Map<string, PolicyTargetOption>;
  sets: string[];
  onClose: () => void;
  onDone: (r: PolicyRule) => void;
}) {
  const [r, setR] = useState<PolicyRule>(rule);
  const [portError, setPortError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const set = (patch: Partial<PolicyRule>) => setR((x) => ({ ...x, ...patch }));
  const missing = r.src.length === 0 || r.dst.length === 0 || r.ports.length === 0;

  return (
    <Modal opened onClose={onClose} title={isNew ? "Add a rule" : `Edit rule ${rule.name ? `"${rule.name}"` : rule.id}`} size="lg">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setTried(true);
          if (!missing) onDone({ ...r, name: r.name.trim(), comment: r.comment.trim() });
        }}
      >
        <Stack gap="sm">
          <TextInput
            label="Name"
            description="Says what the rule is for, as people say it"
            placeholder="Kids may print"
            value={r.name}
            onChange={(e) => set({ name: e.currentTarget.value })}
            maxLength={80}
            data-autofocus
          />
          <Stack gap={4}>
            <Text size="sm" fw={500}>
              What it does
            </Text>
            <SegmentedControl
              value={r.action}
              onChange={(v) => set({ action: v as PolicyRule["action"] })}
              data={[
                { value: "allow", label: "Allow" },
                { value: "deny", label: "Deny" },
              ]}
              color={r.action === "allow" ? "teal" : "red"}
              w={220}
            />
            <Text size="xs" c="dimmed">
              {r.action === "allow"
                ? "Allow opens a connection that the networks' own settings would block."
                : "Deny blocks a connection that the networks' own settings would let through. The tailnet's policy can't deny: SegAP devices block it where they forward the traffic."}
            </Text>
          </Stack>
          <TargetPicker
            label="From"
            description="Who starts the connection: networks, devices on them, SegAP devices, HaLow boards, tailnet users, groups and tags, an address, or a set"
            value={r.src}
            onChange={(v) => set({ src: v })}
            options={options}
            optionsByValue={optionsByValue}
            sets={sets}
            required
            error={tried && r.src.length === 0 ? "Pick at least one" : null}
          />
          <TargetPicker
            label="To"
            description="What it reaches"
            value={r.dst}
            onChange={(v) => set({ dst: v })}
            options={options}
            optionsByValue={optionsByValue}
            sets={sets}
            required
            error={tried && r.dst.length === 0 ? "Pick at least one" : null}
          />
          <TagsInput
            label="Ports"
            description="The destination ports: * (everything), tcp:631, udp:53, tcp+udp:5353, a range tcp:8000-8100, or icmp (ping)"
            data={PORT_SUGGESTIONS}
            value={r.ports}
            onChange={(next) => {
              const p = addPorts(r.ports, next);
              setPortError(p.error);
              set({ ports: p.value });
            }}
            onSearchChange={(s) => s && setPortError(null)}
            error={portError ?? (tried && r.ports.length === 0 ? "At least one entry: * for everything" : undefined)}
            acceptValueOnBlur={false}
            required
          />
          <Textarea label="Comment" description="Optional: why the rule is there" value={r.comment} onChange={(e) => set({ comment: e.currentTarget.value })} maxLength={500} autosize minRows={2} />
          <Switch label="On" description="A rule that is off is kept but doesn't decide anything" checked={r.enabled} onChange={(e) => set({ enabled: e.currentTarget.checked })} />
          <Text size="xs" c="dimmed">
            The rule goes into your draft. Nothing changes on the devices or the tailnet until the policy is saved and applied.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={tried && missing}>
              {isNew ? "Add rule" : "Done"}
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}
