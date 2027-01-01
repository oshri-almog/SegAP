/*
 * The first steps, once: the country, the Wi-Fi of the Pi that SegAP uses, and the name of the new Wi-Fi. SegAP starts
 * with them. Everything can be changed later on the other pages.
 */
import { Alert, Anchor, Button, Group, SegmentedControl, Stack, Stepper, Switch, Text, TextInput } from "@mantine/core";
import { IconCheck, IconQrcode } from "@tabler/icons-react";
import { useState } from "react";
import { Link } from "react-router";
import { Hint, Loading, SectionCard } from "@web/components/basics";
import { type PhoneConfig, effectiveBands, ssidBytes, validateSsid } from "@web/lib/phoneConfig";
import { overlapping } from "@web/pages/devices/config/NetworksEditor";
import { JoinDialog } from "../components/JoinDialog";
import { Failed, PageTitle, Warnings } from "../components/parts";
import { CountryChoice, NoRadio, RadioChoice } from "../components/RadioChoice";
import { Refused, useDraft } from "../draft";
import { moveNetwork } from "../lib/networks";
import { ONE_NETWORK, bandsOf, builtIn, canRun, radioFor, radiosIn, usedBy } from "../lib/radios";
import { plain } from "../lib/words";
import { useNetInfo, usePlatform, useStatus } from "../status";
import type { Band, PlatformInfo, PlatformSettings, Status } from "../types";
import { attention } from "./StatusPage";

/**
 * The band to begin with. On an adapter that knows 5 GHz it is that one while the Pi's own Wi-Fi is on: an access point
 * on 2.4 GHz beside it makes the Pi lose its connection (PI-DESIGN.md, 17.2).
 */
export function firstBand(info: Pick<PlatformInfo, "radios">): Band {
  const five = radioFor("5g", info.radios, { country: "", radios: {} });
  const own = info.radios.some((r) => usedBy(r) && r !== five && (r.channel ? r.channel <= 14 : !bandsOf(r).includes("5g")));
  return five && (own || !canRun(five, "2g")) ? "5g" : "2g";
}

/** The settings to begin with: a default network that has the addresses of the home network gets others (nobody uses it yet). */
export function outOfTheWay(config: PhoneConfig, home: readonly string[]): PhoneConfig {
  return config.groups.reduce((c, g) => (overlapping(g, home) ? moveNetwork(c, g.id, home) : c), config);
}

/** After the start: the Pi took the settings, but its Wi-Fi may not be on the air. */
function NotOn({ status, info }: { status: Status; info: PlatformInfo }) {
  const why = attention(status, info);
  return <Warnings title="The Wi-Fi is not on yet" texts={why.length > 0 ? why : ["This can take a moment. If it stays like this, the Logs page can tell more."]} />;
}

export default function StartPage() {
  const d = useDraft();
  const query = usePlatform();
  const net = useNetInfo().data;
  const status = useStatus().data;
  const info = query.data;
  const [step, setStep] = useState(0);
  const [country, setCountry] = useState<string | null>(null);
  const [radios, setRadios] = useState<PlatformSettings["radios"] | null>(null);
  const [band, setBand] = useState<Band | null>(null);
  const [ssid, setSsid] = useState<string | null>(null);
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const [off, setOff] = useState<Record<string, boolean>>({});
  const [joining, setJoining] = useState<{ id: string; name: string } | null>(null);
  if (!info || !d.config || !d.platform) return d.loadError ? <Failed title="The settings can't be loaded" error={d.loadError} /> : <Loading />;

  const config = d.platform.country === "" ? outOfTheWay(d.config, net?.subnets ?? []) : d.config;
  if (d.saved && d.stored) {
    const on = status?.radios.some((r) => r.up) ?? true;
    return (
      <>
        <PageTitle>{on ? "Your Wi-Fi is on" : "Your Wi-Fi is set up"}</PageTitle>
        <SectionCard>
          <Stack gap="md">
            {status && !on && <NotOn status={status} info={info} />}
            <Alert color="teal" variant="light" icon={<IconCheck size={18} />}>
              <Text size="sm">
                The Wi-Fi is called <b>{d.stored.ssid}</b>. Each network has its own password.
              </Text>
            </Alert>
            {d.stored.groups.filter((g) => g.enabled).map((g) => (
              <Group key={g.id} justify="space-between">
                <Text fw={600}>{g.name}</Text>
                <Button variant="default" leftSection={<IconQrcode size={16} />} onClick={() => setJoining(g)}>
                  Show the password and QR code
                </Button>
              </Group>
            ))}
            <Group>
              <Button component={Link} to="/networks" variant="default">
                Change the networks
              </Button>
              <Button component={Link} to="/status">
                Done
              </Button>
            </Group>
          </Stack>
        </SectionCard>
        <JoinDialog network={joining} onClose={() => setJoining(null)} />
      </>
    );
  }

  const settings: PlatformSettings = { country: country ?? (d.platform.country || info.systemCountry), radios: radios ?? d.platform.radios };
  const here: PlatformInfo = { ...info, radios: radiosIn(info, settings.country) };
  const usable = here.radios.some((r) => canRun(r));
  const useBand = band ?? (d.platform.country ? ((effectiveBands(config)[0] as Band) ?? "2g") : firstBand(here));
  const radio = radioFor(useBand, here.radios, settings);
  const name = ssid ?? config.ssid;
  const single = radio !== null && !radio.apVlan;
  const isOff = (id: string, i: number) => off[id] ?? (single && i > 0);
  const on = config.groups.filter((g, i) => !isOff(g.id, i));
  const next: PhoneConfig = {
    ...config,
    ssid: name,
    bands: [useBand],
    groups: config.groups.map((g, i) => ({ ...g, enabled: !isOff(g.id, i), ...(closed[g.id] !== undefined ? { uplinkLan: !closed[g.id] } : {}) })),
  };
  const nameProblem = validateSsid(name);
  const problem = on.length === 0 ? "Switch on at least one network." : single && on.length > 1 ? ONE_NETWORK : null;

  return (
    <>
      <PageTitle text="Three steps, then your Wi-Fi is on. You can change everything later.">First steps</PageTitle>
      <SectionCard>
        <Stepper active={step} onStepClick={(s) => s < step && setStep(s)} size="xs" wrap={false} allowNextStepsSelect={false} styles={{ separator: { minWidth: 8, marginInline: 8 }, stepBody: { marginInlineStart: 8 } }}>
          <Stepper.Step label="Country">
            <Stack gap="lg" pt="md">
              <CountryChoice info={info} value={settings.country} onChange={setCountry} />
              <Group justify="flex-end">
                <Button onClick={() => setStep(1)} disabled={!settings.country}>
                  Next
                </Button>
              </Group>
            </Stack>
          </Stepper.Step>
          <Stepper.Step label="Radio">
            <Stack gap="lg" pt="md">
              {usable ? (
                <>
                  <Stack gap={6}>
                    <Text size="sm" fw={500}>
                      Band
                    </Text>
                    <SegmentedControl value={useBand} onChange={(v) => setBand(v as Band)} data={[{ value: "2g", label: "2.4 GHz" }, { value: "5g", label: "5 GHz" }]} w="fit-content" aria-label="Band" />
                    <Hint>2.4 GHz reaches further, and every device knows it. 5 GHz is faster, but old and simple devices don't find it.</Hint>
                    {useBand === "2g" && firstBand(here) === "5g" && (
                      <Text size="sm" c="orange">
                        The Pi's own Wi-Fi is on 2.4 GHz too. The two disturb each other, and the Pi can lose its connection: 5 GHz is better here.
                      </Text>
                    )}
                  </Stack>
                  <RadioChoice bands={[useBand]} info={here} net={net} settings={settings} onChange={(s) => setRadios(s.radios)} />
                </>
              ) : (
                <NoRadio />
              )}
              <Warnings title="Needs attention" texts={info.usb.map((t) => plain(t.text))} />
              <Group justify="space-between">
                <Button variant="default" onClick={() => setStep(0)}>
                  Back
                </Button>
                {usable ? (
                  <Button onClick={() => setStep(2)} disabled={!radio}>
                    Next
                  </Button>
                ) : (
                  <Button onClick={() => void query.refetch()} loading={query.isFetching}>
                    Look again
                  </Button>
                )}
              </Group>
              {usable && !radio && <Hint>Choose a Wi-Fi to go on, or another band.</Hint>}
            </Stack>
          </Stepper.Step>
          <Stepper.Step label="Name">
            <Stack gap="lg" pt="md">
              <TextInput label="Name of the new Wi-Fi" description="This is what phones and computers show. All networks use the same name." value={name} onChange={(e) => setSsid(e.currentTarget.value)} error={nameProblem} rightSection={<Text size="xs" c="dimmed" style={{ whiteSpace: "nowrap" }}>{ssidBytes(name)}/32</Text>} rightSectionWidth={52} maw={400} />
              <Stack gap="sm">
                <Text size="sm" fw={500}>
                  Networks to begin with
                </Text>
                <Hint>Each has its own password, which the Pi has made up already. You see it at the end.</Hint>
                {radio && builtIn(radio) && <Hint>{ONE_NETWORK}</Hint>}
                {config.groups.map((g, i) => (
                  <Stack key={g.id} gap="xs" p="sm" style={{ border: "1px solid var(--mantine-color-default-border)", borderRadius: 8 }}>
                    <Switch label={g.name} checked={!isOff(g.id, i)} onChange={(e) => setOff({ ...off, [g.id]: !e.currentTarget.checked })} />
                    {!isOff(g.id, i) && g.internet && (
                      <Switch
                        label="May reach the home network"
                        aria-label={`${g.name} may reach the home network`}
                        description="On: its devices also reach what is in your home, such as a printer. Off: only the internet, which is better for guests."
                        checked={!(closed[g.id] ?? g.uplinkLan === false)}
                        onChange={(e) => setClosed({ ...closed, [g.id]: !e.currentTarget.checked })}
                      />
                    )}
                  </Stack>
                ))}
              </Stack>
              {problem && (
                <Text size="sm" c="red" role="alert">
                  {problem}
                </Text>
              )}
              {d.saveError && !d.saving && <Failed title="The Wi-Fi did not start" error={d.saveError instanceof Refused ? d.saveError.problems.map(plain).join(" ") : d.saveError} />}
              {d.saving && (
                <Text size="sm" role="status">
                  {d.silent ? "The Pi does not answer at the moment. If it can't be reached again, it goes back to the state before by itself." : "Starting the Wi-Fi, and checking that the Pi still answers. This takes up to a minute…"}
                </Text>
              )}
              <Group justify="space-between">
                <Button variant="default" onClick={() => setStep(1)} disabled={d.saving}>
                  Back
                </Button>
                <Button onClick={() => d.submit(next, settings)} loading={d.saving} disabled={!!nameProblem || !!problem}>
                  Start the Wi-Fi
                </Button>
              </Group>
            </Stack>
          </Stepper.Step>
        </Stepper>
      </SectionCard>
      {d.platform.country !== "" && !d.saving && (
        <Text size="sm" c="dimmed">
          SegAP is set up already.{" "}
          <Anchor component={Link} to="/status" inherit>
            Go to its status
          </Anchor>
        </Text>
      )}
    </>
  );
}
