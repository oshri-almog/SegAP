/*
 * Where a router stands: its fixed position, typed or picked on a map (LocationFields). Its parts go into the page's Stack.
 */
import { Text } from "@mantine/core";
import { LocationFields, type PositionPicker } from "./LocationFields";
import { type EditorProps, SectionLabel, nounOf } from "./shared";

export function LocationEditor(props: EditorProps & { picker?: PositionPicker }) {
  const noun = nounOf(props);
  return (
    <>
      <SectionLabel>Location</SectionLabel>
      <Text size="sm" c="dimmed">
        The {noun} has no GPS: set where it stands. It reports this position, so {props.ownPage ? "the management server's map shows" : "the map and the Topology show"} it there, and an
        RC32 on its USB without a GPS fix is placed here too.
      </Text>
      <LocationFields {...props} none={`No location: the ${noun} is not on the map.`} />
    </>
  );
}
