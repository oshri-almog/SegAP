/* Filter controls shared by the list pages. */
import { Select, TextInput } from "@mantine/core";
import { IconSearch } from "@tabler/icons-react";
import type { Site } from "@segap/shared";
import { useSites } from "../api/hooks";

export const NO_SITE = "__none__";
export const ALL = "__all__";

export function SearchInput({ value, onChange, placeholder = "Search" }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  return (
    <TextInput
      leftSection={<IconSearch size={16} />}
      placeholder={placeholder}
      value={value}
      onChange={(e) => onChange(e.currentTarget.value)}
      w={{ base: "100%", xs: 260 }}
      size="sm"
    />
  );
}

/** Site filter: all sites, no site, or one site. */
export function SiteFilter({ value, onChange, withNone = true }: { value: string; onChange: (v: string) => void; withNone?: boolean }) {
  const sites = useSites();
  const data = [
    { value: ALL, label: "All sites" },
    ...(withNone ? [{ value: NO_SITE, label: "No site" }] : []),
    ...(sites.data ?? []).map((s) => ({ value: s.id, label: s.name })),
  ];
  return <Select data={data} value={value} onChange={(v) => onChange(v ?? ALL)} allowDeselect={false} w={{ base: "100%", xs: 180 }} size="sm" />;
}

export function siteMatches(filter: string, siteId: string | null): boolean {
  if (filter === ALL) return true;
  if (filter === NO_SITE) return siteId === null;
  return siteId === filter;
}

export function useSiteNames(): (id: string | null) => string | null {
  const sites = useSites();
  const map = new Map((sites.data ?? []).map((s: Site) => [s.id, s.name]));
  return (id) => (id ? (map.get(id) ?? null) : null);
}

/** Select data for assigning a site ("" = no site). */
export function useSiteOptions(): { value: string; label: string }[] {
  const sites = useSites();
  return [{ value: "", label: "No site" }, ...(sites.data ?? []).map((s) => ({ value: s.id, label: s.name }))];
}
