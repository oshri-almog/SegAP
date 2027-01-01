/* A button that asks an ESP32 device for something at once (routes/esp32.ts): disabled with the reason while it is offline. */
import { Button, type ButtonProps, Tooltip } from "@mantine/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { api, seg } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { qk } from "../../api/hooks";

interface Props<T> extends ButtonProps {
  deviceId: string;
  online: boolean;
  /** After /devices/:id, like "/uplink". */
  path: string;
  body?: unknown;
  /** What to say when it worked; a function gets the answer and may return null to say nothing. */
  done: string | ((r: T) => string | null);
  onDone?: (r: T) => void;
  children: ReactNode;
  "aria-label"?: string;
}

export function EspAction<T>({ deviceId, online, path, body, done, onDone, children, disabled, ...rest }: Props<T>) {
  const qc = useQueryClient();
  const run = useMutation({
    mutationFn: () => api.post<T>(`/devices/${seg(deviceId)}${path}`, body),
    onSuccess: (r) => {
      const text = typeof done === "function" ? done(r) : done;
      if (text) notifySuccess(text);
      onDone?.(r);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: qk.device(deviceId) }),
  });
  return (
    <Tooltip label="SegAP is offline: this needs it connected to the server" disabled={online} withArrow>
      <Button size="compact-sm" variant="default" {...rest} disabled={!online || disabled} loading={run.isPending} onClick={() => run.mutate()}>
        {children}
      </Button>
    </Tooltip>
  );
}
