import type { RoutePreferenceMode } from "../models/planning.ts";
import type { AMapRouteMode } from "./amap/amap-types";
import { isGroundTransferBooking, transportDisplayLabel } from "./booking-semantics.ts";
import { sameRoutePlace } from "./route-location.ts";
import { filterTimelineForMember, numberTimelineNodes, type TimelineEdge, type TimelineNode, type TimelinePlace } from "./timeline-assembler.ts";

type Preference = { dayId: string; fromId: string; toId: string; memberId: string | null; preferredMode: RoutePreferenceMode };
type Point = Pick<TimelinePlace, "id" | "name" | "cityId" | "address"> & { latitude: number; longitude: number };
type MapMode = AMapRouteMode | "rail" | "ground" | "day_tour" | "flight" | "ferry" | "unknown";
type Marker = { place: Point; nodeId: string; kind: "itinerary" | "booking"; highlighted: boolean; number?: number };
export type TripMapOverview = { markers: Marker[]; lines: Line[] };
type Line = { id: string; mode: MapMode; label: string; fromName: string; toName: string; path: [[number, number], [number, number]]; highlighted: boolean };

export const overviewModeStyle: Record<MapMode, { label: string; color: string }> = {
  walking: { label: "步行", color: "#248263" },
  driving: { label: "驾车", color: "#bd601e" },
  taxi: { label: "打车", color: "#a56419" },
  bicycling: { label: "骑行", color: "#237d92" },
  transit: { label: "公共交通", color: "#3b66a9" },
  subway: { label: "公共交通", color: "#3b66a9" },
  bus: { label: "公共交通", color: "#3b66a9" },
  mixed_transit: { label: "公共交通", color: "#3b66a9" },
  rail: { label: "铁路", color: "#6b47a9" },
  day_tour: { label: "一日游", color: "#a54774" },
  ground: { label: "包车 / 接送", color: "#c36024" },
  flight: { label: "飞机", color: "#255a98" },
  ferry: { label: "轮渡", color: "#087f89" },
  unknown: { label: "方式未记录", color: "#777d81" },
};

function hasCoordinates(place: TimelinePlace | null): place is Point {
  return place != null && Number.isFinite(place.latitude) && Number.isFinite(place.longitude);
}

export function buildTripMapOverview({ nodesByDay, edgesByDay, preferences, memberFilter, preferenceMemberId, focusDayId }: {
  nodesByDay: Record<string, TimelineNode[]>;
  edgesByDay: Record<string, TimelineEdge[]>;
  preferences: Preference[];
  memberFilter: string;
  preferenceMemberId: string | null;
  focusDayId: string | null;
}): TripMapOverview {
  const markers = new Map<string, Marker>();
  const visibleNodes = new Map<string, TimelineNode>();
  const journeys = new Map<string, { origin?: TimelineNode; destination?: TimelineNode }>();
  for (const nodes of Object.values(nodesByDay)) {
    const visible = filterTimelineForMember(nodes, memberFilter).filter(node => node.nodeKind !== "anchor");
    const numbers = numberTimelineNodes(visible);
    for (const node of visible) {
      visibleNodes.set(node.id, node);
      if (node.booking?.status !== "cancelled" && node.bookingId && node.endpoint) {
        const journey = journeys.get(node.bookingId) || {};
        journey[node.endpoint] = node;
        journeys.set(node.bookingId, journey);
      }
      if (!hasCoordinates(node.place) || node.booking?.status === "cancelled") continue;
      const current = markers.get(node.place.id);
      const highlighted = node.dayId === focusDayId;
      if (!current || (highlighted && !current.highlighted)) {
        const { id, name, cityId, address, latitude, longitude } = node.place;
        markers.set(id, {
          place: { id, name, cityId, address, latitude, longitude },
          nodeId: node.id, kind: node.source, highlighted, number: numbers.get(node.id),
        });
      }
    }
  }
  const lines: Line[] = [];
  function addLine(id: string, from: TimelineNode, to: TimelineNode, mode: MapMode, label = overviewModeStyle[mode].label) {
    if (!hasCoordinates(from.place) || !hasCoordinates(to.place) || sameRoutePlace(from.place, to.place)) return;
    if (from.booking?.status === "cancelled" || to.booking?.status === "cancelled") return;
    lines.push({
      id, mode, label, fromName: from.place.name, toName: to.place.name, highlighted: from.dayId === focusDayId || to.dayId === focusDayId,
      path: [[from.place.longitude, from.place.latitude], [to.place.longitude, to.place.latitude]],
    });
  }
  const savedModes = new Map(preferences.filter(p => p.memberId === preferenceMemberId)
    .map(p => [JSON.stringify([p.dayId, p.fromId, p.toId]), p.preferredMode]));
  for (const edges of Object.values(edgesByDay)) {
    for (const edge of edges) {
      if (edge.kind !== "local") continue;
      const from = visibleNodes.get(edge.from.id), to = visibleNodes.get(edge.to.id);
      if (!from || !to) continue;
      const mode = savedModes.get(JSON.stringify([edge.dayId, from.id, to.id])) || "unknown";
      addLine(edge.id, from, to, mode);
    }
  }
  for (const [id, { origin, destination }] of journeys) {
    if (!origin || !destination || !origin.booking) continue;
    const booking = origin.booking;
    const mode = booking.type === "train" ? "rail" : booking.type === "flight" ? "flight" : isGroundTransferBooking(booking) ? "ground" : "ferry";
    addLine(`${id}:long-distance`, origin, destination, mode, transportDisplayLabel(booking));
  }
  return { markers: [...markers.values()], lines };
}
