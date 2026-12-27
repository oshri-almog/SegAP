/*
 * "From set <name>": an item a config set put on a device, locked in the device's editors and changed in the set. Its
 * own small module: the device pages load at once, the Global config pages when opened.
 */
import { Anchor, Badge, Tooltip } from "@mantine/core";
import { IconStack3 } from "@tabler/icons-react";
import { Link } from "react-router";

/** An item of a config set on a device: locked there, edited in the set. */
export function FromSetBadge({ setId, setName }: { setId: string | null; setName: string }) {
  const badge = (
    <Badge size="xs" variant="light" color="grape" tt="none" leftSection={<IconStack3 size={10} />} style={{ cursor: setId ? "pointer" : undefined }}>
      From set {setName}
    </Badge>
  );
  return (
    <Tooltip label="An item of a config set: change it in the set (Global config), not here." withArrow multiline w={260}>
      {setId ? (
        <Anchor component={Link} to={`/config/sets/${setId}`} onClick={(e) => e.stopPropagation()} underline="never">
          {badge}
        </Anchor>
      ) : (
        badge
      )}
    </Tooltip>
  );
}
