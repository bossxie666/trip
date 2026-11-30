/* eslint-disable react-hooks/set-state-in-effect, react-hooks/exhaustive-deps, jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions */
"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { mapAreaCity, mapAreaOptions, matchesMapArea, normalizeMapArea } from "@/services/map-areas";
import { useClientReady } from "./useClientReady";
import { sameRoutePlace } from "@/services/route-location";
import { WorkspaceNavLink as Link } from "./WorkspaceNavLink";
import type { AMapRouteMode, AMapRouteResult } from "@/services/amap/amap-types";
import { routeStrokeColor, transitLegStrokeColor } from "@/services/amap/subway-colors";
import { isFerryLeg, routeFare, transitLineSummary } from "@/services/amap/route-presentation";
import { filterTimelineForMember, numberTimelineNodes, type TimelineNode, type TimelineEdge } from "@/services/timeline-assembler";
import { buildTripMapOverview, overviewModeStyle } from "@/services/trip-map-overview";
import { TransportIcon, iconForRouteMode } from "./TransportIcon";
import { type AMapMarker, type AMapNamespace, type AMapObject } from "./amap-client-types";
import { isRecordedTransport, type RoutePreferenceMode } from "@/models/planning";
import { useWorkspaceNavigation } from "./useWorkspaceNavigation";
import { createAMapFrame } from "./amap-frame";
import { MapRecoveryBoundary } from "./MapRecoveryBoundary";

const ManualMapPointEditor = dynamic(() => import("./ManualMapPointEditor").then(module => module.ManualMapPointEditor), { ssr: false });

type Place = { id: string; name: string; cityId?: string | null; address?: string | null; latitude?: number | null; longitude?: number | null; district?: string | null; providerPlaceId?: string | null };
type Day = { id: string; dayNumber: number; date: string | null; title: string; items: { item: { id: string; title: string; dayId: string; sortOrder: number; lockedAt: string | null; placeId: string | null; itemType?: string }; place: Place | null }[] };
type Stop = { id: string; source: "itinerary" | "booking"; title: string; place: Place; sortOrder: number; memberStates?: Record<string, "present" | "absent" | "partial" | "unknown"> };
type Segment = { id: string; from: Stop; to: Stop; crossCity: boolean };
type MapEntry = { place: Place; kind: "itinerary" | "booking" | "recommendation" | "saved" | "candidate"; planStatus: "candidate" | "selected" | "locked"; category?: string | null; areaKey?: string | null; recommendationTitle?: string | null; recommendations?: { id: string; title: string; kind: "place" | "guide"; sortOrder: number }[]; timelineId?: string; nodeNumber?: number; highlighted?: boolean };
type SearchPoi = { id: string; name: string; address: string | null; district: string | null; cityName?: string | null; longitude: number; latitude: number };
type Workspace = { days: Day[]; cities: { id: string; name: string }[]; members?: { id: string; displayName: string }[]; currentMemberId?: string | null; memberFilter?: string; bookings?: { id: string; title: string; type: string; placeId?: string | null; originPlace?: Place | null; destinationPlace?: Place | null; originLabel?: string | null; destinationLabel?: string | null; memberStates?: Record<string, "present" | "absent" | "partial" | "unknown"> }[]; mapPlaces?: MapEntry[]; savedPlaces?: { id: string; place: Place; city: { id: string; name: string }; note?: string | null }[]; routeStopsByDay?: Record<string, Stop[]>; routeSegmentsByDay?: Record<string, Segment[]>; routePreferences?: { dayId: string; fromId: string; toId: string; memberId: string | null; preferredMode: RoutePreferenceMode }[]; timelineNodesByDay?: Record<string, TimelineNode[]>; timelineEdgesByDay?: Record<string, TimelineEdge[]> };

const modeLabels: Record<AMapRouteMode, string> = { walking: "步行", subway: "公共交通", bus: "公共交通", mixed_transit: "公共交通", taxi: "打车", driving: "驾车", bicycling: "骑行", transit: "公共交通" };
const categoryLabels = [{ key: "all", label: "全部" }, { key: "attraction", label: "景点" }, { key: "food", label: "美食" }, { key: "cafe", label: "咖啡" }, { key: "shopping", label: "购物" }, { key: "guide", label: "攻略" }, { key: "other", label: "其他" }];
function minutes(seconds: number | null) { return seconds == null ? "时间待确认" : `${Math.max(1, Math.round(seconds / 60))} 分钟`; }
function distance(meters: number | null) { return meters == null ? "距离待确认" : meters < 1000 ? `${Math.round(meters)} 米` : `${(meters / 1000).toFixed(1)} 公里`; }
function mainLine(route: AMapRouteResult) {
  return transitLineSummary(route.steps || []) || null;
}
function transitStepLabel(step: NonNullable<AMapRouteResult["steps"]>[number]) {
  if (step.mode === "walking") return `步行${step.distanceMeters != null ? ` ${distance(step.distanceMeters)}` : ""}`;
  if (isFerryLeg(step)) return `${step.lineName || "轮渡"}${step.direction ? ` · ${step.direction}` : ""}`;
  if (step.mode === "subway") return `${step.lineName || "地铁线路待确认"}${step.direction ? ` · ${step.direction}` : ""}${step.stationCount ? ` · ${step.stationCount}站` : ""}`;
  if (step.mode === "bus") return `${step.lineName || "公交线路待确认"}${step.direction ? ` · ${step.direction}` : ""}${step.stationCount ? ` · ${step.stationCount}站` : ""}`;
  return step.transfer || step.instruction || "换乘";
}
function shortDate(date: string | null) { return date ? date.slice(5).replace("-", "/") : "日期未定"; }
function mapLabel(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
function placeCategory(entry: MapEntry) { if (entry.category === "hotel" || entry.category === "experience") return "other"; return entry.category || (entry.kind === "recommendation" ? "attraction" : "other"); }
function segmentParticipantSummary(segment: Segment, members: { id: string }[] = []) {
  const memberIds = members.length ? members.map((member) => member.id) : [...new Set([...Object.keys(segment.from.memberStates || {}), ...Object.keys(segment.to.memberStates || {})])];
  if (!memberIds.length || memberIds.some((memberId) => !segment.from.memberStates?.[memberId] || !segment.to.memberStates?.[memberId] || segment.from.memberStates[memberId] === "unknown" || segment.to.memberStates[memberId] === "unknown" || segment.from.memberStates[memberId] === "partial" || segment.to.memberStates[memberId] === "partial")) return { unknown: true, count: null };
  return { unknown: false, count: memberIds.filter((memberId) => segment.from.memberStates?.[memberId] === "present" && segment.to.memberStates?.[memberId] === "present").length };
}

export type PlanMapProps = { slug: string; places?: { id: string; name: string; latitude: number | null; longitude: number | null; candidate: boolean; order: number | null }[]; workspace?: Workspace; activeDayId?: string; mapMode?: "day" | "library"; compact?: boolean; initialArea?: string; overviewDayId?: string | null };

export function PlanMap(props: PlanMapProps) {
  return <MapRecoveryBoundary><PlanMapContent {...props} /></MapRecoveryBoundary>;
}

function PlanMapContent({ slug, places = [], workspace, activeDayId, mapMode = "day", compact = false, initialArea = "all", overviewDayId }: PlanMapProps) {
  const { refreshWorkspace } = useWorkspaceNavigation();
  const router = useRouter();
  const interactive = useClientReady();
  const namespaceRef = useRef<AMapNamespace | null>(null);
  const container = useRef<HTMLDivElement>(null), mapRef = useRef<AMapObject | null>(null), overlays = useRef<unknown[]>([]), markerObjects = useRef<AMapMarker[]>([]), lastFitSignature = useRef(""), focusedFitSignatureRef = useRef(""), fitContextRef = useRef(""), userHasInteractedWithMap = useRef(false), searchAbortRef = useRef<AbortController | null>(null), searchRequestRef = useRef(0), routeAbortRef = useRef<AbortController | null>(null), routeRequestRef = useRef(0);
  const defaultRouteKey = useRef("");
  const [selectedLineId, setSelectedLineId] = useState("");
  const [mapAttempt, setMapAttempt] = useState(0), [mapError, setMapError] = useState("");
  const [ready, setReady] = useState(false), [error, setError] = useState(""), [search, setSearch] = useState(""), [searching, setSearching] = useState(false), [searchResults, setSearchResults] = useState<SearchPoi[]>([]), [selectedSearch, setSelectedSearch] = useState<string | null>(null), [selectedMapEntryId, setSelectedMapEntryId] = useState<string | null>(null), [focusedRecommendationId, setFocusedRecommendationId] = useState<string | null>(null), [bindingBookingId, setBindingBookingId] = useState(""), [area, setArea] = useState(() => normalizeMapArea(initialArea, workspace?.cities || [])), [category, setCategory] = useState("all"), [dayFilter, setDayFilter] = useState("all"), [memberFilter, setMemberFilter] = useState(workspace?.memberFilter || workspace?.currentMemberId || "all"), [targetDayId, setTargetDayId] = useState(activeDayId || ""), [routeResults, setRouteResults] = useState<Record<string, AMapRouteResult>>({}), [routeComparisons, setRouteComparisons] = useState<Record<string, Partial<Record<AMapRouteMode, AMapRouteResult>>>>({}), [routeStale, setRouteStale] = useState<Record<string, boolean>>({}), [routing, setRouting] = useState<string | null>(null), [viewport, setViewport] = useState<{ south: number; west: number; north: number; east: number } | null>(null), [manualPoint, setManualPoint] = useState<{ longitude: number; latitude: number } | null>(null);
  const activeDay = workspace?.days.find((day) => day.id === activeDayId) || workspace?.days[0];
  const timelineNodes = activeDay ? workspace?.timelineNodesByDay?.[activeDay.id] || [] : [];
  const visibleTimelineNodes = filterTimelineForMember(timelineNodes, memberFilter);
  const timelineNumbers = numberTimelineNodes(visibleTimelineNodes);
  const assembledStops = visibleTimelineNodes.filter((node): node is TimelineNode & { place: Place } => Boolean(node.place)).map((node) => ({ id: node.id, source: node.source, title: node.title, place: node.place, sortOrder: node.sortOrder, memberStates: node.memberStates }));
  const fallbackStops = activeDay && workspace?.routeStopsByDay?.[activeDay.id] ? workspace.routeStopsByDay[activeDay.id] : [];
  const allDayStops = workspace?.timelineNodesByDay ? assembledStops : fallbackStops;
  const dayStops = workspace?.timelineNodesByDay
    ? allDayStops
    : memberFilter === "all" ? allDayStops : allDayStops.filter((stop) => stop.memberStates?.[memberFilter] !== "absent");
  const persistedDaySegments = activeDay && workspace?.routeSegmentsByDay?.[activeDay.id] ? workspace.routeSegmentsByDay[activeDay.id] : [];
  const daySegments = persistedDaySegments.length
    ? persistedDaySegments.filter((segment) => memberFilter === "all" || (segment.from.memberStates?.[memberFilter] !== "absent" && segment.to.memberStates?.[memberFilter] !== "absent"))
    : workspace ? [] : dayStops.slice(1).map((to, index) => { const from = dayStops[index]; return { id: `${from.id}-${to.id}`, from, to, crossCity: from.place.cityId !== to.place.cityId }; });
  const entries = useMemo<MapEntry[]>(() => workspace?.mapPlaces || places.map((place) => ({ place: { ...place, cityId: "", address: null }, kind: place.candidate ? "candidate" : "itinerary", planStatus: place.candidate ? "candidate" : "selected" })), [workspace, places]);
  const overview = useMemo(() => {
    if (mapMode !== "day" || overviewDayId === undefined || !workspace?.timelineNodesByDay) return null;
    return buildTripMapOverview({
      nodesByDay: compact && overviewDayId ? { [overviewDayId]: workspace.timelineNodesByDay[overviewDayId] || [] } : workspace.timelineNodesByDay,
      edgesByDay: compact && overviewDayId ? { [overviewDayId]: workspace.timelineEdgesByDay?.[overviewDayId] || [] } : workspace.timelineEdgesByDay || {},
      preferences: workspace.routePreferences || [],
      memberFilter,
      preferenceMemberId: memberFilter === "all" ? workspace.currentMemberId || null : memberFilter,
      focusDayId: overviewDayId,
    });
  }, [compact, mapMode, memberFilter, overviewDayId, workspace]);
  const selectedLine = overview?.lines.find(line => line.id === selectedLineId);
  const selectedEstimate = selectedLine && routeResults[selectedLine.id]?.mode === selectedLine.mode ? routeResults[selectedLine.id] : undefined;
  const mapEntries = useMemo<MapEntry[]>(() => {
    if (overview) return overview.markers.map(marker => ({
      place: marker.place,
      kind: marker.kind,
      planStatus: "selected",
      highlighted: marker.highlighted,
      timelineId: marker.nodeId,
      nodeNumber: marker.highlighted ? marker.number : undefined,
    }));

    if (workspace && mapMode === "day") {
      return dayStops.map((stop, index) => ({
        place: stop.place,
        kind: stop.source === "booking" ? "booking" as const : "itinerary" as const,
        planStatus: "selected" as const,
        category: null,
        areaKey: null,
        recommendationTitle: null,
        recommendations: undefined,
        timelineId: stop.id,
        nodeNumber: timelineNumbers.get(stop.id) || index + 1,
      }));
    }
    if (!workspace) return entries;
    if (mapMode === "day") {
      const order = new Map(dayStops.map((stop, index) => [stop.place.id, index]));
      return entries.filter((entry) => order.has(entry.place.id)).sort((a, b) => (order.get(a.place.id) ?? 9999) - (order.get(b.place.id) ?? 9999) || a.place.id.localeCompare(b.place.id));
    }
    // A Day filter is a visual highlight, not a hard hide.  The library map is
    // an all-trip spatial overview; non-matching places remain visible but are
    // deliberately muted by the marker layer below.
    return entries.filter((entry) => matchesMapArea(entry.place, area, workspace.cities) && (category === "all" || placeCategory(entry) === category));
  }, [area, category, dayFilter, dayStops, entries, mapMode, overview, workspace]);
  const stopNumbers = new Map(mapEntries.map(entry => [entry.timelineId, entry.nodeNumber]));
  const stopLabel = (stop: { id: string; title: string }) => {
    const number = stopNumbers.get(stop.id);
    return number == null ? stop.title : `${number}. ${stop.title}`;
  };
  const visible = useMemo(() => mapEntries.filter((entry) => entry.place.latitude != null && entry.place.longitude != null), [mapEntries]);
  const focusedEntries = useMemo(() => focusedRecommendationId ? visible.filter((entry) => entry.recommendations?.some(({ id }) => id === focusedRecommendationId)).sort((a, b) => (a.recommendations?.find(({ id }) => id === focusedRecommendationId)?.sortOrder ?? 999) - (b.recommendations?.find(({ id }) => id === focusedRecommendationId)?.sortOrder ?? 999)) : [], [focusedRecommendationId, visible]);
  const focusedFitSignature = `${focusedRecommendationId || ""}:${focusedEntries.map((entry) => entry.place.id).join(",")}`;
  const fitSignature = [
    mapMode,
    overview && !compact ? "all-trip" : activeDay?.id || "",
    mapMode === "library" ? `${area}:${category}:${dayFilter}` : memberFilter,
    visible.map((entry) => `${entry.place.id}:${entry.place.longitude}:${entry.place.latitude}`).join(","),
  ].join("|");
  const fitContext = [mapMode, overview && !compact ? "all-trip" : activeDay?.id || "", area, category, dayFilter, memberFilter, visible.map((entry) => entry.place.id).join(",")].join("|");
  const dayHighlightIds = useMemo(() => new Set((workspace?.days.find((day) => day.id === dayFilter)?.items || []).map(({ item }) => item.placeId).filter((id): id is string => Boolean(id))), [dayFilter, workspace]);
  const areaOptions = mapAreaOptions(workspace?.cities || [], entries.map(entry => entry.place), area);
  const searchCity = mapAreaCity(area, workspace?.cities || []);
  const searchRegion = mapMode === "library" ? (area === "tonglu" ? "桐庐" : searchCity?.name || "") : "";
  useEffect(() => { setArea(normalizeMapArea(initialArea, workspace?.cities || [])); }, [initialArea, workspace?.cities]);
  function changeArea(value: string) {
    setArea(value);
    const query = new URLSearchParams(window.location.search);
    query.set("area", value);
    router.replace(`${window.location.pathname}?${query}`);
  }
  useEffect(() => {
    let cancelled = false, frame = 0, attempts = 0;
    let observer: ResizeObserver | null = null;
    let disposeFrame: (() => void) | undefined;
    const controller = new AbortController();
    setReady(false); setMapError(""); lastFitSignature.current = "";
    const mount = () => {
      const host = container.current;
      if (cancelled || !host) return;
      if ((host.clientWidth < 2 || host.clientHeight < 2) && attempts < 30) {
        attempts += 1;
        frame = window.requestAnimationFrame(mount);
        return;
      }
      createAMapFrame(host, controller.signal).then(({ AMap, target, dispose }) => {
        disposeFrame = dispose;
        if (cancelled) { dispose(); return; }
        namespaceRef.current = AMap;
        try { const first = visible[0]?.place; mapRef.current = new AMap.Map(target, { zoom: first ? 11 : 4, center: first ? [first.longitude!, first.latitude!] : [104, 35], viewMode: "2D" }); }
        catch { dispose(); setMapError("地图初始化失败，请重试。"); return; }
        if (typeof ResizeObserver !== "undefined") {
          observer = new ResizeObserver(() => mapRef.current?.resize?.());
          observer.observe(host);
        }
        setReady(true);
      }).catch((caught) => { if (!cancelled) setMapError(caught instanceof Error ? caught.message : "地图加载失败。"); });
    };
    frame = window.requestAnimationFrame(mount);
    return () => {
      cancelled = true; controller.abort(); window.cancelAnimationFrame(frame);
      observer?.disconnect(); mapRef.current?.destroy(); mapRef.current = null;
      namespaceRef.current = null; disposeFrame?.();
    };
  }, [mapAttempt]);
  useEffect(() => { setMemberFilter(workspace?.memberFilter || workspace?.currentMemberId || "all"); }, [workspace?.memberFilter, workspace?.currentMemberId]);
  useEffect(() => { if (mapMode === "library") setFocusedRecommendationId(new URLSearchParams(window.location.search).get("focusRecommendation")); }, [mapMode]);
  useEffect(() => { if (!ready || !mapRef.current?.on) return; const map = mapRef.current; const updateViewport = () => { const bounds = map.getBounds?.(), sw = bounds?.getSouthWest?.(), ne = bounds?.getNorthEast?.(); if (sw && ne) setViewport({ south: sw.lat, west: sw.lng, north: ne.lat, east: ne.lng }); }; const markInteraction = () => { userHasInteractedWithMap.current = true; }; map.on("moveend", updateViewport); map.on("zoomend", updateViewport); map.on("dragstart", markInteraction); map.on("zoomstart", markInteraction); map.on("movestart", markInteraction); updateViewport(); return () => { map.off?.("moveend", updateViewport); map.off?.("zoomend", updateViewport); map.off?.("dragstart", markInteraction); map.off?.("zoomstart", markInteraction); map.off?.("movestart", markInteraction); }; }, [ready]);
  useEffect(() => {
    if (compact || !workspace || !ready || !mapRef.current?.on) return;
    const map = mapRef.current;
    const pickPoint = (event?: unknown) => {
      const lnglat = (event as { lnglat?: { lng?: number; lat?: number; getLng?: () => number; getLat?: () => number } } | undefined)?.lnglat;
      const longitude = lnglat?.lng ?? lnglat?.getLng?.(), latitude = lnglat?.lat ?? lnglat?.getLat?.();
      if (longitude != null && latitude != null && Number.isFinite(longitude) && Number.isFinite(latitude)) setManualPoint({ longitude, latitude });
    };
    map.on("click", pickPoint);
    return () => map.off?.("click", pickPoint);
  }, [ready, compact, Boolean(workspace)]);
  useEffect(() => {
    const map = mapRef.current, AMap = namespaceRef.current;
    if (!ready || !map || !AMap) return;
    if (overlays.current.length) map.remove(overlays.current);
    const markers = visible.map((entry) => {
      const recommendationOrder = focusedRecommendationId ? entry.recommendations?.find(({ id }) => id === focusedRecommendationId)?.sortOrder : null;
      const markerNumber = mapMode === "day" ? entry.nodeNumber || null : recommendationOrder != null ? recommendationOrder + 1 : null;
      const inFocusedGroup = !focusedRecommendationId || entry.recommendations?.some(({ id }) => id === focusedRecommendationId);
      const baseOpacity = (entry.kind === "candidate" ? .28 : entry.kind === "saved" ? .58 : entry.kind === "recommendation" ? .78 : 1) * (inFocusedGroup ? 1 : .25);
      const mutedByDay = mapMode === "library" && dayFilter !== "all" && !dayHighlightIds.has(entry.place.id) ? .38 : 1;
      const selected = selectedMapEntryId === entry.place.id;
      const showLabel = !overview || entry.highlighted || selected;
      const label = markerNumber ? `${markerNumber}. ${entry.place.name}` : entry.place.name;
      const marker = new AMap.Marker({
        position: [entry.place.longitude!, entry.place.latitude!],
        title: entry.place.name,
        opacity: baseOpacity * mutedByDay * (overviewDayId && !entry.highlighted && !selected ? .48 : 1),
        zIndex: selected ? 150 : entry.highlighted ? 120 : 100,
        ...(showLabel ? { label: { content: mapLabel(label), direction: "top" } } : {}),
      });
      marker.on?.("click", () => { setSelectedMapEntryId(entry.place.id); setSelectedSearch(null); setFocusedRecommendationId(entry.recommendations?.[0]?.id || null); });
      return marker;
    });
    markerObjects.current = markers;
    const overviewLines = new Map(overview?.lines.map(line => [line.id, line]));
    const routeOverlay = (id: string, options: Record<string, unknown>) => {
      const polyline = new AMap.Polyline(options);
      if (!compact && overviewLines.has(id)) polyline.on?.("click", () => setSelectedLineId(id));
      return polyline;
    };
    const lines = Object.entries(routeResults).flatMap(([segmentId, route]) => {
      const overviewLine = overviewLines.get(segmentId);
      if (overview && (!overviewLine || overviewLine.mode === "ground" || overviewLine.mode === "day_tour")) return [];
      const segment = daySegments.find((candidate) => candidate.id === segmentId);
      const cityName = segment ? workspace?.cities.find((city) => city.id === segment.from.place.cityId)?.name : null;
      const legLines = (route.steps || []).filter((leg) => leg.polyline?.length > 1).map((leg) => routeOverlay(segmentId, { path: leg.polyline, strokeColor: overview && leg.mode === "walking" ? overviewModeStyle.walking.color : transitLegStrokeColor(leg, cityName), strokeWeight: 5, strokeOpacity: .88, showDir: true }));
      if (legLines.length) return legLines;
      const strokeColor = overview ? overviewModeStyle[route.mode].color : routeStrokeColor(route.mode, route.steps || [], cityName);
      return (route.polylines || []).map((path) => routeOverlay(segmentId, { path, strokeColor, strokeWeight: 5, strokeOpacity: .88, showDir: true }));
    });
    const schematicLines = (overview?.lines || []).filter(line => {
      const route = routeResults[line.id];
      return !route || line.mode === "ground" || line.mode === "day_tour" || (!route.polylines?.some(path => path.length > 1) && !route.steps?.some(step => (step.polyline?.length || 0) > 1));
    }).map(line => routeOverlay(line.id, {
      path: line.path,
      strokeColor: overviewModeStyle[line.mode].color,
      strokeOpacity: overviewDayId && !line.highlighted ? .34 : .86,
      strokeWeight: line.highlighted ? 4 : 3,
      strokeStyle: "dashed",
      strokeDasharray: [5, 4],
      showDir: line.highlighted,
      zIndex: line.highlighted ? 60 : 50,
    }));
    const resultMarkers = searchResults.map((poi) => {
      const marker = new AMap.Marker({ position: [poi.longitude, poi.latitude], title: poi.name, opacity: selectedSearch === poi.id ? 1 : .72, label: { content: mapLabel(`搜索 · ${poi.name}`), direction: "top" } });
      marker.on?.("click", () => { setSelectedSearch(poi.id); setSelectedMapEntryId(null); });
      return marker;
    });
    overlays.current = [...schematicLines, ...lines, ...markers, ...resultMarkers];
    if (overlays.current.length) map.add(overlays.current);
  }, [compact, dayFilter, dayHighlightIds, focusedRecommendationId, mapEntries, mapMode, overview, overviewDayId, ready, routeResults, searchResults, selectedMapEntryId, selectedSearch, visible]);
  useEffect(() => { const map = mapRef.current; if (!ready || !map || !focusedRecommendationId || !focusedEntries.length || userHasInteractedWithMap.current || focusedFitSignatureRef.current === focusedFitSignature) return; const groupMarkers = markerObjects.current.filter((_, index) => visible[index]?.recommendations?.some(({ id }) => id === focusedRecommendationId)); if (groupMarkers.length) { focusedFitSignatureRef.current = focusedFitSignature; map.setFitView(groupMarkers); } }, [focusedEntries, focusedFitSignature, focusedRecommendationId, ready, visible]);
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !markerObjects.current.length) return;
    // A focused guide owns the fit. Do not immediately replace its component
    // bounds with the generic fit for every visible library marker.
    if (mapMode === "library" && focusedRecommendationId && focusedEntries.length) return;
    if (fitContextRef.current !== fitContext) { fitContextRef.current = fitContext; userHasInteractedWithMap.current = false; }
    if (userHasInteractedWithMap.current || lastFitSignature.current === fitSignature) return;
    lastFitSignature.current = fitSignature;
    map.setFitView(markerObjects.current);
  }, [fitContext, fitSignature, focusedEntries.length, focusedRecommendationId, mapMode, ready]);
  useEffect(() => { if (!ready || !mapRef.current?.setCenter || !searchResults.length) return; const poi = searchResults.find((item) => item.id === selectedSearch) || searchResults[0]; mapRef.current.setCenter?.([poi.longitude, poi.latitude]); }, [ready, searchResults, selectedSearch]);
  useEffect(() => {
    routeRequestRef.current += 1;
    routeAbortRef.current?.abort();
    setRouting(null);
    setRouteResults({});
    setRouteComparisons({});
    setRouteStale({});
    setTargetDayId(activeDayId || workspace?.days[0]?.id || "");
  }, [activeDayId, mapMode, memberFilter, workspace]);
  useEffect(() => {
    searchAbortRef.current?.abort();
    if (!search.trim()) { setSearchResults([]); setSearching(false); return; }
    const controller = new AbortController(); searchAbortRef.current = controller; const requestId = ++searchRequestRef.current;
    const timer = window.setTimeout(async () => {
      setSearching(true); setError("");
      try {
        const params = new URLSearchParams({ keywords: search.trim(), tripSlug: slug });
        if (mapMode === "library" && searchCity) params.set("cityId", searchCity.id);
        if (searchRegion) params.set("region", searchRegion);
        const response = await fetch(`/api/amap/places/search?${params}`, { signal: controller.signal });
        const payload = await response.json() as { pois?: typeof searchResults; error?: string };
        if (requestId !== searchRequestRef.current) return;
        if (!response.ok) throw new Error(payload.error || "搜索失败");
        setSearchResults(payload.pois || []);
      } catch (caught) {
        if (controller.signal.aborted || requestId !== searchRequestRef.current) return;
        setError(caught instanceof Error ? caught.message : "网络异常，请重试。");
      } finally { if (requestId === searchRequestRef.current) setSearching(false); }
    }, 320);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [mapMode, search, searchCity, searchRegion, slug]);
  function savedModeFor(segment: Segment) { return workspace?.routePreferences?.find((preference) => preference.dayId === activeDay?.id && preference.fromId === segment.from.id && preference.toId === segment.to.id && (preference.memberId === memberFilter || (memberFilter === "all" && preference.memberId === (workspace.currentMemberId || null))))?.preferredMode; }
  function preferredFor(segment: Segment) {
    const mode = savedModeFor(segment);
    return isRecordedTransport(mode) ? null : mode || "transit";
  }
  async function planSegment(segment: Segment, mode: AMapRouteMode, persistPreference = true) {
    if (sameRoutePlace(segment.from.place, segment.to.place)) return;
    const cached = routeComparisons[segment.id]?.[mode];
    if (cached) {
      setRouteResults((current) => ({ ...current, [segment.id]: cached })); setRouteStale((current) => ({ ...current, [segment.id]: false }));
      if (!persistPreference) return;
    }
    routeAbortRef.current?.abort();
    const controller = new AbortController(); routeAbortRef.current = controller; const requestId = ++routeRequestRef.current;
    setRouting(segment.id); setError("");
    try {
      let route = cached;
      if (!route) {
        const response = await fetch(`/api/trips/${encodeURIComponent(slug)}/plan/routes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ originPlaceId: segment.from.place.id, destinationPlaceId: segment.to.place.id, mode }), signal: controller.signal });
        const payload = await response.json() as { route?: AMapRouteResult; error?: string };
        if (requestId !== routeRequestRef.current) return;
        if (!response.ok || !payload.route) throw new Error(payload.error || "路线暂时无法计算，请重试。");
        route = payload.route;
        setRouteResults((current) => ({ ...current, [segment.id]: route! }));
        setRouteComparisons((current) => ({ ...current, [segment.id]: { ...(current[segment.id] || {}), [mode]: route! } }));
        setRouteStale((current) => ({ ...current, [segment.id]: false }));

      }
      if (persistPreference && requestId === routeRequestRef.current) {
        const preference = await fetch(`/api/trips/${encodeURIComponent(slug)}/plan/preferences`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ dayId: activeDay?.id, fromSource: segment.from.source, fromId: segment.from.id, toSource: segment.to.source, toId: segment.to.id, preferredMode: mode }), signal: controller.signal });
        if (!preference.ok) setError("路线已显示，但交通偏好暂未保存。");
      }
    } catch (caught) {
      if (controller.signal.aborted || requestId !== routeRequestRef.current) return;
      // Keep an already successful result visible when a refresh fails.  It is
      // labelled below so a transient AMap outage never blanks the plan.
      if (routeResults[segment.id]) setRouteStale((current) => ({ ...current, [segment.id]: true }));
      setError(caught instanceof Error ? caught.message : "路线暂时无法计算，请重试。");
    } finally { if (requestId === routeRequestRef.current) setRouting(null); }
  }
  useEffect(() => { if (mapMode !== "day" || !activeDay || !daySegments.length || overviewDayId === null) return; const first = daySegments.find((segment) => !segment.crossCity && !sameRoutePlace(segment.from.place, segment.to.place) && preferredFor(segment) && (!overview || savedModeFor(segment))); if (!first || defaultRouteKey.current === `${activeDay.id}:${first.id}:${memberFilter}:${preferredFor(first)}` || routeResults[first.id] || routing) return; defaultRouteKey.current = `${activeDay.id}:${first.id}:${memberFilter}:${preferredFor(first)}`; const mode = preferredFor(first); if (mode) void planSegment(first, mode, false); }, [activeDay, daySegments, mapMode, memberFilter, overview, overviewDayId, routeResults, routing]);
  async function saveSearch(action: "add" | "save" | "recommendation") { const poi = searchResults.find((item) => item.id === selectedSearch); if (!poi) return; setSearching(true); try { const endpoint = action === "add" ? `/api/trips/${encodeURIComponent(slug)}/plan/items` : action === "save" ? `/api/trips/${encodeURIComponent(slug)}/saved-places` : `/api/trips/${encodeURIComponent(slug)}/recommendations`; const cityId = mapMode === "library" ? searchCity?.id : undefined; const body = action === "add" ? { dayId: targetDayId || activeDay?.id, providerPlaceId: poi.id, cityId, itemType: "place" } : action === "save" ? { providerPlaceId: poi.id, cityId } : { title: poi.name, providerPlaceId: poi.id, cityId, category: "attraction", areaKey: area === "tonglu" ? "tonglu" : area === "hangzhou" ? "hangzhou" : area === "shanghai" ? "shanghai" : null, areaLabel: area === "tonglu" ? "桐庐" : poi.cityName || searchCity?.name || null }; const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); const payload = await response.json() as { error?: string }; if (!response.ok) throw new Error(payload.error || "保存失败"); refreshWorkspace(); } catch (caught) { setError(caught instanceof Error ? caught.message : "保存失败"); } finally { setSearching(false); } }
  async function bindSearchToBooking() {
    const poi = searchResults.find((item) => item.id === selectedSearch);
    if (!poi || !bindingBookingId) return;
    setSearching(true); setError("");
    try {
      const placeResponse = await fetch(`/api/trips/${encodeURIComponent(slug)}/plan/places`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ providerPlaceId: poi.id, cityId: mapMode === "library" ? searchCity?.id : undefined }) });
      const placePayload = await placeResponse.json() as { place?: { id: string }; error?: string };
      if (!placeResponse.ok || !placePayload.place) throw new Error(placePayload.error || "地点保存失败");
      const bookingResponse = await fetch(`/api/trips/${encodeURIComponent(slug)}/budget/bookings/${encodeURIComponent(bindingBookingId)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ placeId: placePayload.place.id }) });
      const bookingPayload = await bookingResponse.json() as { error?: string };
      if (!bookingResponse.ok) throw new Error(bookingPayload.error || "订单绑定失败");
      refreshWorkspace();
    } catch (caught) { setError(caught instanceof Error ? caught.message : "订单绑定失败"); }
    finally { setSearching(false); }
  }
  async function saveMapEntry(action: "add" | "save" | "recommendation") {
    const entry = entries.find((candidate) => candidate.place.id === selectedMapEntryId);
    if (!entry || !workspace) return;
    if (action === "add" && entry.kind === "booking") return;
    setSearching(true); setError("");
    try {
      const endpoint = action === "add" ? `/api/trips/${encodeURIComponent(slug)}/plan/items` : action === "save" ? `/api/trips/${encodeURIComponent(slug)}/saved-places` : `/api/trips/${encodeURIComponent(slug)}/recommendations`;
      const body = action === "add" ? { dayId: targetDayId || activeDay?.id, placeId: entry.place.id, itemType: "place" } : action === "save" ? { placeId: entry.place.id } : { title: entry.recommendationTitle || entry.place.name, placeId: entry.place.id, category: entry.category && ["attraction", "food", "cafe", "shopping", "hotel", "experience", "other"].includes(entry.category) ? entry.category : "attraction" };
      const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error || "保存失败");
      refreshWorkspace();
    } catch (caught) { setError(caught instanceof Error ? caught.message : "保存失败"); }
    finally { setSearching(false); }
  }
  async function saveSavedAsRecommendation(saved: NonNullable<Workspace["savedPlaces"]>[number]) {
    setSearching(true); setError("");
    try {
      const savedArea = saved.city.name.includes("杭州") ? "hangzhou" : saved.city.name.includes("上海") ? "shanghai" : null;
      const response = await fetch(`/api/trips/${encodeURIComponent(slug)}/recommendations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: saved.place.name, placeId: saved.place.id, category: "attraction", areaKey: savedArea, areaLabel: saved.city.name, summary: saved.note || saved.place.address || null }) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error || "收藏攻略失败");
      refreshWorkspace();
    } catch (caught) { setError(caught instanceof Error ? caught.message : "收藏攻略失败"); }
    finally { setSearching(false); }
  }
  async function searchThisArea() { if (!workspace) return; setSearching(true); setError(""); try { const params = new URLSearchParams({ keywords: search.trim() || (area === "tonglu" ? "桐庐 景点" : "景点"), tripSlug: slug }); if (searchCity) params.set("cityId", searchCity.id); if (searchRegion) params.set("region", searchRegion); if (viewport) params.set("rectangle", `${viewport.west},${viewport.south};${viewport.east},${viewport.north}`); const response = await fetch(`/api/amap/places/search?${params}`); const payload = await response.json() as { pois?: typeof searchResults; error?: string }; if (!response.ok) throw new Error(payload.error || "区域搜索失败"); setSearchResults(payload.pois || []); setSelectedSearch(null); } catch (caught) { setError(caught instanceof Error ? caught.message : "区域搜索失败"); } finally { setSearching(false); } }

  function renderRouteDirectory() {
    if (mapMode !== "day" || !workspace || overviewDayId === null) return null;
    return (
      <section className="route-directory">
        <header>
          <div>
            <span>ROUTE</span>
            <h3>{activeDay ? `${shortDate(activeDay.date)} · 下一站怎么走` : "当天路线"}</h3>
          </div>
          <small>
            只显示相邻地点之间的简洁路线摘要
            {memberFilter !== "all" &&
            dayStops.some(
              (stop) =>
                stop.memberStates?.[memberFilter] === "unknown" ||
                stop.memberStates?.[memberFilter] === "partial",
            )
              ? " · 当天成员尚未设置"
              : ""}
          </small>
        </header>
        {dayStops.length < 2 ? (
          <p className="map-empty">这一天至少需要两个带坐标的地点，才可以生成路线段。</p>
        ) : null}
        {daySegments.map((segment) => {
          const route = routeResults[segment.id];
          const recordedMode = savedModeFor(segment);
          const mode = route?.mode || preferredFor(segment) || "transit";
          const alternatives = routeComparisons[segment.id] || {};
          const participantSummary = segmentParticipantSummary(segment, workspace.members || []);
          return (
            <article className="route-segment-card" key={segment.id}>
              <div className="route-segment-head">
                <b>{stopLabel(segment.from)}</b>
                <span>→</span>
                <b>{stopLabel(segment.to)}</b>
              </div>
              <div className="route-participant-summary">
                {participantSummary.unknown ? (
                  <Link href={`/trips/${encodeURIComponent(slug)}/plan?view=planning&day=${encodeURIComponent(activeDay?.id || "")}#day-presence-${encodeURIComponent(activeDay?.id || "")}`}>
                    当天成员尚未设置 ›
                  </Link>
                ) : (
                  <span>参与人数 {participantSummary.count} 人（由相邻节点推导）</span>
                )}
              </div>
              {sameRoutePlace(segment.from.place, segment.to.place) ? <p className="cross-city-note">同一地点，无需交通</p> : segment.crossCity ? (
                <p className="cross-city-note">
                  跨城市交通不在市内路线估算中，请在订单或行程中确认长途交通。
                </p>
              ) : isRecordedTransport(recordedMode) ? (
                <p className="cross-city-note">{overviewModeStyle[recordedMode].label}</p>
              ) : (
                <>
                  <div className="route-choice">
                    <span>
                      {modeLabels[mode]}
                      {route
                        ? ` · ${minutes(route.durationSeconds)} · ${distance(route.distanceMeters)}`
                        : " · 推荐方案"}
                    </span>
                    <details>
                      <summary>比较路线</summary>
                      <div className="route-compare-buttons">
                        {(["transit", "taxi", "walking", "bicycling"] as AMapRouteMode[]).map((value) => (
                          <button
                            type="button"
                            key={value}
                            onClick={() => void planSegment(segment, value)}
                            disabled={routing === segment.id}
                          >
                            {modeLabels[value]}
                          </button>
                        ))}
                      </div>
                    </details>
                  </div>
                  {route ? (
                    <div className="route-detail">
                      <span className="route-mode-label"><TransportIcon kind={iconForRouteMode(route.mode)} size={14} />{modeLabels[route.mode]}</span>
                      {routeStale[segment.id] ? <b className="route-stale-label">上次查询结果</b> : null}
                      <span>{distance(route.distanceMeters)}</span>
                      <span>{minutes(route.durationSeconds)}</span>
                      <span>{routeFare(route)}</span>
                      {mainLine(route) ? <span>线路 {mainLine(route)}</span> : null}
                      {route.steps?.length ? <details className="route-step-details"><summary>查看步骤</summary><ol className="route-steps">{route.steps.map((step, stepIndex) => <li key={`${step.mode}-${stepIndex}`}><b>{step.mode === "subway" ? "地铁" : step.mode === "bus" ? "公交" : step.mode === "walking" ? "步行" : "换乘"}</b><span>{transitStepLabel(step)}</span>{step.fromStation || step.toStation ? <small>{[step.fromStation, step.toStation].filter(Boolean).join(" → ")}</small> : null}</li>)}</ol></details> : null}
                      {routeStale[segment.id] ? (
                        <button
                          type="button"
                          onClick={() => void planSegment(segment, route.mode, false)}
                          disabled={routing === segment.id}
                        >
                          重新刷新
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  {Object.keys(alternatives).length > 1 ? (
                    <div className="route-alternatives">
                      {Object.entries(alternatives).map(([alternativeMode, alternative]) =>
                        alternative ? (
                          <button
                            type="button"
                            key={alternativeMode}
                            className={alternativeMode === mode ? "active" : ""}
                            onClick={() => void planSegment(segment, alternativeMode as AMapRouteMode)}
                          >
                            <b>{modeLabels[alternativeMode as AMapRouteMode]}</b>
                            <small>
                              {minutes(alternative.durationSeconds)} · {distance(alternative.distanceMeters)} · {routeFare(alternative)}{mainLine(alternative) ? ` · ${mainLine(alternative)}` : ""}
                            </small>
                          </button>
                        ) : null,
                      )}
                    </div>
                  ) : null}
                </>
              )}
            </article>
          );
        })}
      </section>
    );
  }


    return <div className={`plan-map-surface ${mapMode === "library" ? "library-map" : "route-map"}${compact ? " compact-map" : ""}`}>
    {!compact && workspace && <div className="map-filter-bar"><div className="map-search"><input disabled={!interactive} value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索地点、餐厅、酒店…" aria-label="地图搜索地点"/><button type="button" onClick={() => setSearch(search.trim())} disabled={!interactive || searching}>{searching ? "搜索中…" : "搜索"}</button></div><div className="map-target-day"><label>加入目标 Day<select value={targetDayId || activeDay?.id || ""} onChange={(event) => setTargetDayId(event.target.value)}>{workspace.days.map((day) => <option key={day.id} value={day.id}>{shortDate(day.date)} · {day.title}</option>)}</select></label>{mapMode === "library" && <button type="button" onClick={searchThisArea} disabled={!interactive || searching || (!searchCity && !viewport)}>{searching ? "搜索中…" : "搜索此区域"}</button>}<button type="button" onClick={() => setError("请点击地图上的准确位置来创建手动地点。")}>在地图上选点</button><button type="button" onClick={() => { userHasInteractedWithMap.current = false; lastFitSignature.current = ""; mapRef.current?.setFitView(markerObjects.current); }} disabled={!interactive || !ready}>适配视野</button></div>{mapMode === "library" && <><div className="map-filter-row"><span>地域</span>{areaOptions.map((item) => <button disabled={!interactive} type="button" className={area === item.key ? "active" : ""} key={item.key} onClick={() => changeArea(item.key)}>{item.label}</button>)}</div><div className="map-filter-row"><span>分类</span>{categoryLabels.map((item) => <button disabled={!interactive} type="button" className={category === item.key ? "active" : ""} key={item.key} onClick={() => setCategory(item.key)}>{item.label}</button>)}</div><div className="map-filter-row"><span>Day</span><button disabled={!interactive} type="button" className={dayFilter === "all" ? "active" : ""} onClick={() => setDayFilter("all")}>全部</button>{workspace.days.map((day) => <button disabled={!interactive} type="button" className={dayFilter === day.id ? "active" : ""} key={day.id} onClick={() => setDayFilter(day.id)}>{shortDate(day.date)}</button>)}</div></>}{mapMode === "day" && <div className="map-filter-row"><span>路线成员</span><button disabled={!interactive} type="button" className={memberFilter === "all" ? "active" : ""} onClick={() => setMemberFilter("all")}>全体</button>{(workspace.members || []).map((member) => <button disabled={!interactive} type="button" className={memberFilter === member.id ? "active" : ""} key={member.id} onClick={() => setMemberFilter(member.id)}>{member.displayName}</button>)}</div>}</div>}
    {!compact && searchResults.length > 0 && <div className="map-search-results"><b>搜索结果 · 选择后可加入或暂存</b>{searchResults.map((poi) => <article key={poi.id} className={selectedSearch === poi.id ? "selected" : ""} onClick={() => setSelectedSearch(poi.id)}><div><strong>{poi.name}</strong><small>{[poi.district, poi.address].filter(Boolean).join(" · ") || "暂无地址"}</small></div>{selectedSearch === poi.id && <div className="map-search-actions"><button type="button" onClick={() => saveSearch("add")} disabled={!targetDayId}>加入 {shortDate((workspace?.days.find((day) => day.id === targetDayId) || activeDay)?.date || null)}</button><button type="button" onClick={() => saveSearch("save")}>暂存</button><button type="button" onClick={() => saveSearch("recommendation")}>收藏攻略</button>{workspace?.bookings?.length ? <div className="map-binding-actions"><select aria-label="选择要绑定的订单" value={bindingBookingId} onChange={(event) => setBindingBookingId(event.target.value)}><option value="">绑定到订单…</option>{workspace.bookings.map((booking) => <option key={booking.id} value={booking.id}>{booking.title}</option>)}</select><button type="button" onClick={bindSearchToBooking} disabled={!bindingBookingId}>绑定到订单</button></div> : null}</div>}</article>)}</div>}
    {!compact && selectedMapEntryId && mapMode === "library" && (() => { const entry = entries.find((candidate) => candidate.place.id === selectedMapEntryId); if (!entry) return null; const canAdd = entry.kind !== "booking"; return <section className="map-entry-actions"><div><b>{entry.place.name}</b><small>{entry.place.address || "已在旅行地点库中"}</small></div><div><button type="button" onClick={() => saveMapEntry("add")} disabled={!canAdd || !targetDayId}>{canAdd ? `加入 ${shortDate((workspace?.days.find((day) => day.id === targetDayId) || activeDay)?.date || null)}` : "Booking 地点"}</button>{entry.kind !== "saved" && <button type="button" onClick={() => saveMapEntry("save")}>暂存</button>}{entry.kind !== "recommendation" && <button type="button" onClick={() => saveMapEntry("recommendation")}>收藏攻略</button>}<button type="button" className="map-entry-dismiss" onClick={() => setSelectedMapEntryId(null)}>关闭</button></div></section>; })()}
    {!compact && manualPoint && workspace && <ManualMapPointEditor slug={slug} point={manualPoint} cities={workspace.cities} defaultCityId={searchCity?.id || ""} bookings={workspace.bookings || []} onClose={changed => { setManualPoint(null); if (changed) refreshWorkspace(); }} onSaved={() => { setManualPoint(null); refreshWorkspace(); }} />}
    {!compact && mapMode === "library" && workspace?.savedPlaces?.length ? <section className="saved-place-list"><header><b>暂存地点</b><small>不属于正式行程，选择后再加入目标 Day</small></header>{workspace.savedPlaces.map((saved) => <article key={saved.id}><div><strong>{saved.place.name}</strong><small>{saved.place.address || saved.note || "暂存地点"}</small></div><div><button type="button" onClick={async () => { const response = await fetch(`/api/trips/${encodeURIComponent(slug)}/plan/items`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dayId: targetDayId || activeDay?.id, placeId: saved.place.id, itemType: "place" }) }); if (response.ok) refreshWorkspace(); }}>加入 Day</button><button type="button" onClick={() => saveSavedAsRecommendation(saved)} disabled={!interactive || searching}>收藏攻略</button><button type="button" onClick={async () => { const response = await fetch(`/api/trips/${encodeURIComponent(slug)}/saved-places?id=${encodeURIComponent(saved.id)}`, { method: "DELETE" }); if (response.ok) refreshWorkspace(); }}>删除</button></div></article>)}</section> : null}
    {overview && <div className="trip-map-key" aria-label="路线图例">
      <strong>{overview.markers.length} 个地点</strong>
      {[...new Map(overview.lines.map(line => [overviewModeStyle[line.mode].label, overviewModeStyle[line.mode]])).values()].map(style =>
        <span key={style.label}><i style={{ borderColor: style.color }} />{style.label}</span>
      )}
      {overview.lines.length > 0 && <small>虚线为方向示意</small>}
    </div>}
    {!compact && overview && overview.lines.length > 0 && <div className="trip-map-picked">
      <label>路段详情 <select value={selectedLine?.id || ""} onChange={event => setSelectedLineId(event.target.value)}>
        <option value="">选择路段</option>
        {overview.lines.map(line => <option key={line.id} value={line.id}>{line.fromName} → {line.toName} · {line.label}</option>)}
      </select></label>
      {selectedLine && <p role="status">
        <strong>{selectedLine.fromName} → {selectedLine.toName}</strong> · {selectedLine.label}
        {selectedEstimate && (selectedEstimate.distanceMeters != null || selectedEstimate.durationSeconds != null)
          ? ` · 高德估算 ${[selectedEstimate.distanceMeters != null ? distance(selectedEstimate.distanceMeters) : "", selectedEstimate.durationSeconds != null ? minutes(selectedEstimate.durationSeconds) : ""].filter(Boolean).join(" / ")}`
          : " · 暂无里程或用时"}
      </p>}
    </div>}
    {overview && selectedMapEntryId && <div className="trip-map-picked" role="status">
      {overview.markers.find(marker => marker.place.id === selectedMapEntryId)?.place.name}
    </div>}
    {!compact && renderRouteDirectory()}
    <div className="plan-map-canvas-wrap"><div ref={container} className="plan-map-canvas" aria-label="高德地图" />{!ready && !mapError && <p role="status">地图加载中…</p>}{mapError && <div className="map-recovery" role="alert"><p>{mapError}</p><button type="button" onClick={() => setMapAttempt((attempt) => attempt + 1)}>重新加载地图</button></div>}{ready && !visible.length && <p>当前视图还没有带坐标的地点。</p>}</div>
    {!compact && mapMode === "library" && <p className="map-hint">攻略地图默认展示整趟旅行的地点分布。正式行程、Booking、攻略素材、暂存地点和候选点会用不同透明度区分（候选点为淡色 Marker）；拖动后点击“搜索此区域”才会请求候选 POI。</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>;
}
