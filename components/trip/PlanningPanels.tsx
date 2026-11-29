import { type ReactNode } from "react";

export function PlanningPanels({ itinerary, map }: { itinerary: ReactNode; map?: ReactNode }) {
  return <div className="plan-columns knowledge-compact"><section className="itinerary-panel">{itinerary}</section>{map}</div>;
}
