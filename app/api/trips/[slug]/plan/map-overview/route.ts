import { getPlanWorkspace } from "@/services/plan-workspace-service.server";
import { createTripRequestContext } from "@/services/request-data-context.server";
import { buildTripMapOverview } from "@/services/trip-map-overview";

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const context = await createTripRequestContext(slug);
  const headers = { "cache-control": "private, no-store" };
  if (!context.actor) return Response.json({ error: "请先登录。" }, { status: 401, headers });
  if (!context.permissions.canRead) return Response.json({ error: "行程不存在。" }, { status: 404, headers });

  const workspace = await getPlanWorkspace(slug, context.actor.id, { view: "overview", requestContext: context });
  if (!workspace) return Response.json({ error: "行程不存在。" }, { status: 404, headers });
  const query = new URL(request.url).searchParams;
  const requestedMember = query.get("member");
  const memberFilter = requestedMember === "all" || workspace.trip.members?.some(member => member.id === requestedMember)
    ? requestedMember!
    : context.actor.id;
  const focusDayId = workspace.days.find(day => day.id === query.get("day"))?.id ?? null;
  const overview = buildTripMapOverview({
    nodesByDay: workspace.timelineNodesByDay,
    edgesByDay: workspace.timelineEdgesByDay,
    preferences: workspace.routePreferences,
    focusDayId,
    memberFilter,
    preferenceMemberId: memberFilter === "all" ? context.actor.id : memberFilter,
  });
  return Response.json({ overview }, { headers });
}
