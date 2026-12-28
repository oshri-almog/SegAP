/* The management server's theme, with controls a finger can hit. */
import { mergeThemeOverrides } from "@mantine/core";
import { theme as shared } from "@web/theme";

export const theme = mergeThemeOverrides(shared, {
  components: {
    ActionIcon: { defaultProps: { size: "lg" } },
    Drawer: { defaultProps: { closeButtonProps: { "aria-label": "Close" } } },
    Modal: { defaultProps: { closeButtonProps: { "aria-label": "Close" } } },
  },
});
