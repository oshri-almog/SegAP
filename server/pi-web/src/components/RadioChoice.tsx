/* Which Wi-Fi of the Pi SegAP uses, and the country: for the Wi-Fi page and the first steps. */
import { Alert, Badge, Group, Radio as RadioButton, Select, Stack, Text } from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import { countryChoices } from "../lib/countries";
import { NO_RADIO, builtIn, canRun, onlyConnection, radioFacts, radioFor, radioName, usedBy, weakness } from "../lib/radios";
import { bandName } from "../lib/words";
import type { Band, NetInfo, PlatformInfo, PlatformSettings, Radio } from "../types";
import { ask } from "./parts";

export function CountryChoice({ info, value, onChange, disabled }: { info: PlatformInfo; value: string; onChange: (country: string) => void; disabled?: boolean }) {
  const own = info.radios.find((r) => usedBy(r));
  const other = info.systemCountry !== "" && value !== "" && value !== info.systemCountry;
  return (
    <Stack gap="xs">
      <Select
        label="Country"
        description="Where the Pi is. The country decides which Wi-Fi channels are allowed. It applies to the whole Pi."
        placeholder="Choose the country"
        data={countryChoices(info.countries)}
        value={value || null}
        onChange={(v) => v && onChange(v)}
        searchable
        allowDeselect={false}
        nothingFoundMessage="No such country"
        disabled={disabled}
        maw={360}
      />
      {other && own && (
        <Text size="sm" c="orange">
          The Pi's own Wi-Fi is connected with the country {info.systemCountry}. If its channel is not allowed in the new country, the change is refused or undone.
        </Text>
      )}
    </Stack>
  );
}

export function NoRadio() {
  return (
    <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="No suitable Wi-Fi">
      <Text size="sm">{NO_RADIO}</Text>
    </Alert>
  );
}

const AUTO = "auto";

/** The radio for one band. */
function BandRadio({ band, bands, info, net, settings, onChange, disabled }: {
  band: Band;
  bands: readonly Band[];
  info: PlatformInfo;
  net: NetInfo | undefined;
  settings: PlatformSettings;
  onChange: (s: PlatformSettings) => void;
  disabled?: boolean;
}) {
  const mac = settings.radios[band]?.toLowerCase();
  const rest = Object.fromEntries(Object.entries(settings.radios).filter(([b]) => b !== band));
  const auto = radioFor(band, info.radios, { ...settings, radios: rest }, bands);
  const gone = mac && !info.radios.some((r) => r.permMac === mac);
  const pick = (r: Radio) => onChange({ ...settings, radios: { ...rest, [band]: r.permMac } });
  const choose = (value: string) => {
    if (value === AUTO) return onChange({ ...settings, radios: rest });
    const r = info.radios.find((x) => x.permMac === value);
    if (!r) return;
    const used = usedBy(r);
    if (!used) return pick(r);
    ask({
      title: "Use the Pi's own Wi-Fi?",
      text: `The Pi's own Wi-Fi (${used}) will be off while SegAP runs. Make sure the Pi is connected in another way, such as a network cable.`,
      yes: "Use it",
      onYes: () => pick(r),
    });
  };
  return (
    <RadioButton.Group value={mac ?? AUTO} onChange={choose} label={`Wi-Fi for ${bandName(band)}`}>
      <Stack gap="sm" mt="xs">
        <RadioButton value={AUTO} disabled={disabled} label="Automatic" description={auto ? `Now: ${radioName(auto)}` : "Takes a USB Wi-Fi adapter for several networks. There is none that is free now."} />
        {info.radios.map((r) => {
          const only = onlyConnection(r, net);
          const weak = canRun(r) ? weakness(r) : null;
          return (
            <RadioButton
              key={r.permMac}
              value={r.permMac}
              disabled={disabled || !canRun(r, band) || only}
              label={
                <Group gap={6}>
                  {radioName(r)}
                  {usedBy(r) && <Badge size="xs" color="orange" variant="light" tt="none">in use</Badge>}
                </Group>
              }
              description={only ? "It is the Pi's only connection. Connect the Pi with a cable first, or plug in a USB Wi-Fi adapter for SegAP." : (
                  <>
                    {radioFacts(r).join(" · ")}
                    {weak && (
                      <Text span display="block" size="xs" c="orange">
                        {weak}
                      </Text>
                    )}
                  </>
                )}
            />
          );
        })}
        {gone && <RadioButton value={mac} disabled label="The adapter chosen before" description="It is not plugged in. SegAP uses it again as soon as it is back." />}
      </Stack>
    </RadioButton.Group>
  );
}

export function RadioChoice({ bands, ...p }: { bands: readonly Band[]; info: PlatformInfo; net: NetInfo | undefined; settings: PlatformSettings; onChange: (s: PlatformSettings) => void; disabled?: boolean }) {
  if (!p.info.radios.some((r) => canRun(r))) return <NoRadio />;
  const chosen = bands.map((b) => radioFor(b, p.info.radios, p.settings, bands));
  return (
    <Stack gap="lg">
      {bands.map((b) => (
        <BandRadio key={b} band={b} bands={bands} {...p} />
      ))}
      {bands.filter((_, i) => !chosen[i]).map((b) => (
        <Text key={b} size="sm" c="orange">
          SegAP has no Wi-Fi for {bandName(b)} now, so its {bandName(b)} network stays off. Choose one above, or another band.
        </Text>
      ))}
      {bands.length > 1 && chosen[0] && chosen[0] === chosen[1] && (
        <Text size="sm" c="orange">
          {radioName(chosen[0])} runs one band at a time. For both bands choose two, or plug in one more.
        </Text>
      )}
      {chosen.some((r) => r && builtIn(r)) && (
        <Text size="sm" c="dimmed">
          The built-in Wi-Fi runs one network, and keeping its devices apart is up to the Pi's own chip. For guests and for several networks a USB Wi-Fi adapter is better.
        </Text>
      )}
    </Stack>
  );
}
