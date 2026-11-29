import { sites } from "@openai/sites-vite-plugin";
import vinext from "vinext";
import { defineConfig } from "vite";
import hostingConfig from "./.openai/hosting.json";

const SITE_CREATOR_PLACEHOLDER_DATABASE_ID =
  "00000000-0000-4000-8000-000000000000";

const { d1, r2 } = hostingConfig;
const isSelfHostedBuild = process.env.TRIP_SELF_HOSTED_BUILD === "1";

// macOS Seatbelt blocks FSEvents, so Codex previews need polling for HMR.
const isCodexSeatbeltSandbox = process.env.CODEX_SANDBOX === "seatbelt";

const localBindingConfig = {
  main: process.env.TRIP_VISUAL_PREVIEW === "1" && process.env.NODE_ENV !== "production"
    ? "./scripts/visual-preview-worker.ts" : "./worker/index.ts",
  compatibility_flags: isSelfHostedBuild ? [] : ["nodejs_compat"],
  d1_databases: !isSelfHostedBuild && d1
    ? [
        {
          binding: d1,
          database_name: "site-creator-d1",
          database_id: SITE_CREATOR_PLACEHOLDER_DATABASE_ID,
        },
      ]
    : [],
  r2_buckets: !isSelfHostedBuild && r2
    ? [
        {
          binding: r2,
          bucket_name: "site-creator-r2",
        },
      ]
    : [],
};

export default defineConfig(async () => {
  // Keep Wrangler and Miniflare state project-local. These are non-secret tool
  // settings; application environment belongs in ignored `.env*` files.
  process.env.WRANGLER_WRITE_LOGS ??= "false";
  process.env.WRANGLER_LOG_PATH ??= ".wrangler/logs";
  process.env.MINIFLARE_REGISTRY_PATH ??= ".wrangler/registry";

  // Wrangler snapshots its log path while the Cloudflare plugin is imported.
  const { cloudflare } = await import("@cloudflare/vite-plugin");

  return {
    server: isCodexSeatbeltSandbox
      ? { watch: { useFsEvents: false, usePolling: true } }
      : { host: "127.0.0.1" },
    plugins: [
      vinext(),
      sites(),
      {
        name: "trip-shared-client-chunks",
        configEnvironment(name: string) {
          if (name !== "client") return;
          return { build: { rolldownOptions: { output: { codeSplitting: { groups: [
            // Consolidate tiny shared modules without merging route-owned editors.
            { name: "navigation-runtime", test: /[\\/]vinext[\\/]dist[\\/](?:shims|client|utils)[\\/]/, priority: 20 },
            { name: "workspace-controls", test: /[\\/]components[\\/]trip[\\/](?:WorkspaceNavLink|useWorkspaceNavigation|WorkspaceOverlay|EditorDialog|DeferredEditor|editor-request|modal-events|DayNavigation|AccommodationListControl|TransportIcon|useClientReady|ItineraryActionIcon)\.tsx?$/, priority: 20 },
            { name: "planning-controls", test: /[\\/]components[\\/]trip[\\/](?:RecentPlanningDays|BookingCreateControl|BookingPlaceControl|BookingEditControl|PlaceDiscoveryControl|KnowledgeTripPicker|DayPresenceControl|PlanAddControl|KnowledgeReferenceControl|ItineraryItemControl|ItineraryItemPlaceControl|ItineraryOrderControls|PlanningDesktopMap)\.tsx$/, priority: 20 },
            { name: "site-controls", test: /[\\/]components[\\/]site[\\/]/, priority: 20 },
            { name: "icons", test: /[\\/]lucide-react[\\/]/, priority: 20 },
          ] } } } } };
        },
      },
      cloudflare({
        viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
        config: localBindingConfig,
      }),
    ],
  };
});
