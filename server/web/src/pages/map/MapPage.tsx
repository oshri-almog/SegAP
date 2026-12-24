/* Map and AP recommendations (Phase 2). The map view (MapLibre) loads only when its tab opens. */
import { Tabs } from "@mantine/core";
import { IconBulb, IconMap2 } from "@tabler/icons-react";
import { lazy, Suspense } from "react";
import { useNavigate, useParams } from "react-router";
import { Loading, PageHeader } from "../../components/common";
import { RecommendationsView } from "./RecommendationsView";

const GeoMapView = lazy(() => import("./GeoMapView"));

export default function MapPage() {
  const { tab } = useParams();
  const navigate = useNavigate();
  const current = tab === "recommendations" ? "recommendations" : "map";
  return (
    <>
      <PageHeader title="Map" subtitle="Where your units, phones and routers are, how well the HaLow signal covers each place, and better APs to use" />
      <Tabs value={current} onChange={(v) => navigate(v === "recommendations" ? "/map/recommendations" : "/map")} keepMounted={false}>
        <Tabs.List mb="md">
          <Tabs.Tab value="map" leftSection={<IconMap2 size={16} />}>
            Map
          </Tabs.Tab>
          <Tabs.Tab value="recommendations" leftSection={<IconBulb size={16} />}>
            Recommendations
          </Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="map">
          <Suspense fallback={<Loading label="Loading the map…" />}>
            <GeoMapView />
          </Suspense>
        </Tabs.Panel>
        <Tabs.Panel value="recommendations">
          <RecommendationsView />
        </Tabs.Panel>
      </Tabs>
    </>
  );
}
