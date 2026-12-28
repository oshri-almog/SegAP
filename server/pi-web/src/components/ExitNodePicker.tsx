/* Finds an exit node in the tailnet for a network. The Pi can only ask through a network that is signed in. */
import { Button, Group, Stack, Text } from "@mantine/core";
import { IconSearch } from "@tabler/icons-react";
import { useMutation } from "@tanstack/react-query";
import { Dot, Hint } from "@web/components/basics";
import { rpc } from "../api";
import { useStatus } from "../status";
import type { ExitNode } from "../types";
import { Failed } from "./parts";

export function ExitNodePicker({ id, onPick }: { id: string; onPick: (ip: string, name: string) => void }) {
  const groups = useStatus().data?.groups ?? [];
  const signedIn = groups.filter((g) => g.ts?.state === "Running").map((g) => g.id);
  const asked = signedIn.includes(id) ? id : signedIn[0];
  const find = useMutation({ mutationFn: (via: string) => rpc<{ nodes: ExitNode[] | null }>("ts_exit_nodes", { id: via }, 30_000) });
  if (!asked) {
    return <Hint>To choose from a list, a network has to be signed in to Tailscale first: type any address of your exit node now, or look it up at login.tailscale.com.</Hint>;
  }
  const nodes = find.data?.nodes ?? [];
  return (
    <Stack gap="xs">
      <Button variant="default" w="fit-content" leftSection={<IconSearch size={16} />} onClick={() => find.mutate(asked)} loading={find.isPending}>
        Find exit nodes
      </Button>
      <Failed title="Your tailnet can't be searched" error={find.error} />
      {find.data && nodes.length === 0 && <Hint>There is no exit node in your tailnet. Offer one on a device first, in its Tailscale settings.</Hint>}
      <Group gap="xs">
        {nodes.map((n) => (
          <Button key={n.ip} variant="light" color={n.online ? "blue" : "gray"} leftSection={<Dot color={n.online ? "teal" : "gray"} />} onClick={() => onPick(n.ip, n.name)}>
            {n.name}
            <Text span size="xs" ml={6}>
              {n.online ? "" : "offline"}
            </Text>
          </Button>
        ))}
      </Group>
    </Stack>
  );
}
