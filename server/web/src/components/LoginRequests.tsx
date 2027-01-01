/*
 * A device asks for the login of a HaLow board on its USB (admins; API.md "Logins of HaLow boards"): one click gives
 * it. On the device's page and on the dashboard, live: the requests come with the device's summary.
 */
import { Alert, Button, Group, Stack, Text } from "@mantine/core";
import { IconKey } from "@tabler/icons-react";
import { notifications } from "@mantine/notifications";
import type { DeviceSummary, LoginAnswerResult, LoginRequest } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, seg } from "../api/client";
import { notifySuccess } from "../api/errors";
import { useRole } from "../auth/roles";

type Answer = "give" | "always" | "no";

function Request({ device, r }: { device: DeviceSummary; r: LoginRequest }) {
  const qc = useQueryClient();
  const send = useMutation({
    mutationFn: (answer: Answer) => api.post<LoginAnswerResult>(`/login-requests/${seg(r.id)}`, { answer }),
    onSuccess: (sent, answer) => {
      if (answer === "no") return;
      if (sent.message) notifications.show({ color: "yellow", message: sent.message, autoClose: 15_000 });
      else notifySuccess(`${device.name} has the login of ${r.unit} now.${answer === "always" ? " It gets those of other paired units by itself." : ""}`);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ["devices"] }),
  });
  const button = (answer: Answer, label: string, variant: string) => (
    <Button size="compact-sm" variant={variant} color={answer === "no" ? "gray" : undefined} disabled={send.isPending && send.variables !== answer}
      loading={send.isPending && send.variables === answer} onClick={() => send.mutate(answer)}>
      {label}
    </Button>
  );
  return (
    <Stack gap={4}>
      <Text size="sm">
        <b>{device.name}</b> asks for the login of <b>{r.unit}</b> (serial {r.serial}), which it reports on its USB.
      </Text>
      <Group gap="xs">
        {button("give", "Give it", "filled")}
        {button("always", "Always for this device", "light")}
        {button("no", "No", "subtle")}
      </Group>
    </Stack>
  );
}

export function LoginRequests({ devices }: { devices: DeviceSummary[] }) {
  const { isAdmin } = useRole();
  const asked = devices.flatMap((device) => device.loginRequests.map((r) => ({ device, r })));
  if (!isAdmin || asked.length === 0) return null;
  return (
    <Alert variant="light" color="yellow" icon={<IconKey size={18} />} title="Login asked for">
      <Stack gap="sm">
        {asked.map(({ device, r }) => <Request key={r.id} device={device} r={r} />)}
        <Text size="xs" c="dimmed">
          "Give it" also approves the device for this unit. "Always for this device": it can then get the login of every paired unit it can reach.
          Say no if you didn't plug this board in there.
        </Text>
      </Stack>
    </Alert>
  );
}
