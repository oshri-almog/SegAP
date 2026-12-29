import { Alert, Button, Center, Stack, Text } from "@mantine/core";
import { Component, type ReactNode } from "react";

/** After an update of SegAP the old page's files are gone, and a part that was not loaded yet can't come any more. */
export class Reloadable extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <Center mih="60vh" p="md">
        <Alert color="orange" title="This part of the page can't be shown" maw={420}>
          <Stack gap="sm">
            <Text size="sm">Most likely SegAP was updated, or the connection to the Pi was lost. Load the page again.</Text>
            <Button color="orange" onClick={() => window.location.reload()}>
              Load the page again
            </Button>
          </Stack>
        </Alert>
      </Center>
    );
  }
}
