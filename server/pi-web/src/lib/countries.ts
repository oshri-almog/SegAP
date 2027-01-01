/* Names of countries. They come from the browser itself, as nothing is loaded from the internet. */

let names: Intl.DisplayNames | null | undefined;

export function countryName(code: string): string {
  if (names === undefined) {
    try {
      names = new Intl.DisplayNames(["en"], { type: "region" });
    } catch {
      names = null;
    }
  }
  try {
    return names?.of(code) ?? code;
  } catch {
    return code; // not a country's code
  }
}

/** For a list to choose from, by name. */
export const countryChoices = (codes: readonly string[]): { value: string; label: string }[] =>
  codes.map((c) => ({ value: c, label: `${countryName(c)} (${c})` })).sort((a, b) => a.label.localeCompare(b.label));
