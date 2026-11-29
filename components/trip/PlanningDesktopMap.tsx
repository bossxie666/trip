"use client";
import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";
import type { PlanMapProps } from "./PlanMap";
import type { TripMapOverview } from "@/services/trip-map-overview";
import { WorkspaceNavLink } from "./WorkspaceNavLink";

const LazyPlanMap = dynamic<PlanMapProps>(() => import("./PlanMap").then((module) => module.PlanMap), {
  ssr: false,
  loading: () => <div className="planning-map-placeholder">地图准备中…</div>,
});

export function PlanningDesktopMap({ fullHref, ...props }: PlanMapProps & { fullHref: string }) {
  const placeholder = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; overview?: TripMapOverview; failed?: boolean }>();
  const { slug, overviewDayId, workspace } = props;
  const query = new URLSearchParams({ day: overviewDayId || "all", member: workspace?.memberFilter || "all" }).toString();
  const key = `${slug}?${query}`;

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") {
      const timer = window.setTimeout(() => setVisible(true), 0);
      return () => window.clearTimeout(timer);
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setVisible(true);
      observer.disconnect();
    });
    if (placeholder.current) observer.observe(placeholder.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    fetch(`/api/trips/${encodeURIComponent(slug)}/plan/map-overview?${query}`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
    }).then(async response => {
      if (!response.ok) throw new Error("无法读取全程地图");
      const { overview } = await response.json() as { overview: TripMapOverview };
      setResult({ key, overview });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ key, failed: true });
    });
    return () => controller.abort();
  }, [attempt, key, query, slug, visible, workspace]);

  const current = result?.key === key ? result : undefined;
  return <section className="planning-map-panel">
    <header><h2>全程地图</h2><WorkspaceNavLink href={fullHref}>放大查看 →</WorkspaceNavLink></header>
    {current?.overview ? <LazyPlanMap {...props} overviewData={current.overview} compact /> :
      <div ref={placeholder} className="planning-map-placeholder">
        {current?.failed ? <button type="button" onClick={() => setAttempt(value => value + 1)}>重试加载地图</button> : "地图准备中…"}
      </div>}
  </section>;
}
