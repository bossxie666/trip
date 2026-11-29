/** Cloudflare Worker entry point for the vinext-starter template. */
import { handleImageOptimization, DEFAULT_DEVICE_SIZES, DEFAULT_IMAGE_SIZES } from "vinext/server/image-optimization";
import { readCookie, sessionCookieName, verifySessionMemberId } from "../services/session";
import { safeInternalReturnTo } from "../services/return-to";
import { mapCanvasPath, mapCanvasCspForOrigin, mapCanvasResponse } from "../services/map-canvas";
import { runWithVerifiedSession } from "../services/session-request-context.server";
import { hasValidRequestOrigin, apiError } from "../services/api-response";

interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  TRIP_SPACE_INVITE_CODE: string;
  TRIP_SPACE_SESSION_SECRET: string;
  AMAP_JS_API_KEY: string;
  AMAP_JS_SECURITY_CODE: string;
  AMAP_WEB_SERVICE_KEY: string;
  MEDIA: R2Bucket;
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  R2_BUCKET_NAME?: string;
  IMAGES: {
    input(stream: ReadableStream): {
      transform(options: Record<string, unknown>): {
        output(options: { format: string; quality: number }): Promise<{ response(): Response }>;
      };
    };
  };
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

const publicAssetPrefixes = ["/_next/", "/assets/", "/fonts/", "/maps/"];
const publicAssetFiles = new Set(["/favicon.svg", "/file.svg", "/globe.svg", "/window.svg", "/og.png", "/og-card.jpg", "/robots.txt", "/sitemap.xml", "/manifest.webmanifest"]);

function isPublicPath(pathname: string) {
  return pathname === "/unlock"
    || pathname === "/register"
    || pathname === "/api/register"
    || pathname === "/api/session"
    || publicAssetFiles.has(pathname)
    || publicAssetPrefixes.some((prefix) => pathname.startsWith(prefix));
}

function withSecurityHeaders(response: Response, url: URL, requestId: string, timing?: { workerMs: number; sessionMs: number }) {
  const headers = new Headers(response.headers);
  headers.set("x-request-id", requestId);
  if (timing) headers.append("server-timing", `trip-worker;dur=${timing.workerMs}, trip-session;dur=${timing.sessionMs}`);
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
  headers.set("content-security-policy", "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data: blob: https:; font-src 'self' data: https:; style-src 'self' 'unsafe-inline' https:; script-src 'self' 'unsafe-inline' https:; connect-src 'self' https:; worker-src 'self' blob:");
  if (url.pathname === mapCanvasPath) {
    headers.set("content-security-policy", mapCanvasCspForOrigin(url.origin));
    headers.set("x-frame-options", "SAMEORIGIN");
  }
  if (url.protocol === "https:") headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  const secured = new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  // Vinext emits script preloads without the module fetch credentials mode.
  // Matching anonymous CORS prevents Chrome discarding and fetching them again.
  type Rewriter = { on(selector: string, handler: { element(element: { getAttribute(name: string): string | null; setAttribute(name: string, value: string): void }): void }): Rewriter; transform(response: Response): Response };
  const Rewriter = (globalThis as typeof globalThis & { HTMLRewriter?: new () => Rewriter }).HTMLRewriter;
  if (headers.get("content-type")?.includes("text/html") && Rewriter) {
    return new Rewriter().on('link[rel="preload"][as="script"]', {
      element(element) {
        if (element.getAttribute("href")?.startsWith("/_next/static/")) element.setAttribute("crossorigin", "anonymous");
      },
    }).transform(secured);
  }
  return secured;
}

// Image security config. SVG sources with .svg extension auto-skip the
// optimization endpoint on the client side (served directly, no proxy).
// To route SVGs through the optimizer (with security headers), set
// dangerouslyAllowSVG: true in next.config.js and uncomment below:
// const imageConfig: ImageConfig = { dangerouslyAllowSVG: true };

const worker = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const requestId = crypto.randomUUID();
    const startedAt = Date.now();
    const sessionStats = { reuses: 0 };
    const measureTripPage = request.method === "GET" && (url.pathname === "/trips" || /^\/trips\/[^/]+\/plan$/.test(url.pathname));
    let sessionMs: number | undefined;

    const finish = (response: Response, failureCategory?: string) => {
      const durationMs = Date.now() - startedAt;
      const timing = measureTripPage && sessionMs !== undefined && response.ok ? { workerMs: durationMs, sessionMs } : undefined;
      const secured = withSecurityHeaders(response, url, requestId, timing);
      console.log(JSON.stringify({ type: "request", requestId, method: request.method, route: url.pathname, status: secured.status, durationMs, sessionReuses: sessionStats.reuses, failureCategory: failureCategory || null }));
      return secured;
    };

    try {
      if (url.pathname.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(request.method) && !hasValidRequestOrigin(request)) {
        return finish(apiError(request, 403, "INVALID_ORIGIN", "无法验证请求来源。"), "origin");
      }
      if (url.pathname === "/favicon.ico") return finish(Response.redirect(new URL("/favicon.svg", request.url), 308));
      if (url.pathname === "/_vinext/image") {
      const allowedWidths = [...DEFAULT_DEVICE_SIZES, ...DEFAULT_IMAGE_SIZES];
      const response = await handleImageOptimization(request, {
        fetchAsset: (path) => env.ASSETS.fetch(new Request(new URL(path, request.url))),
        transformImage: async (body, { width, format, quality }) => {
          const result = await env.IMAGES.input(body).transform(width > 0 ? { width } : {}).output({ format, quality });
          return result.response();
        },
      }, allowedWidths);
        return finish(response);
      }

      const token = readCookie(request, sessionCookieName);
      let memberId: string | null = null;
      if (!isPublicPath(url.pathname)) {
        const sessionStartedAt = Date.now();
        memberId = await verifySessionMemberId(token, env.TRIP_SPACE_SESSION_SECRET, env.DB);
        if (memberId && measureTripPage) sessionMs = Date.now() - sessionStartedAt;
        // Session verification already joins the member and checks enabled status.
        if (!memberId) {
          if (url.pathname.startsWith("/api/")) return finish(Response.json({ code: "UNAUTHORIZED", message: "登录已失效，请重新登录。", error: "登录已失效，请重新登录。", requestId }, { status: 401, headers: { "cache-control": "no-store" } }), "authentication");
          const unlock = new URL("/unlock", request.url);
          unlock.searchParams.set("returnTo", safeInternalReturnTo(`${url.pathname}${url.search}`));
          return finish(Response.redirect(unlock, 302), "authentication");
        }
      }

      const appHeaders = new Headers(request.headers); appHeaders.set("x-request-id", requestId);
      if (url.pathname === mapCanvasPath) return finish(mapCanvasResponse());
      const variantPath = request.method === "PUT" && /^\/api\/media\/([^/]+)\/variants\/([^/]+)$/.exec(url.pathname);
      if (variantPath && memberId) {
        const { saveBrowserMediaVariant } = await import("../services/media-variant-upload.server");
        return finish(await saveBrowserMediaVariant(request, decodeURIComponent(variantPath[1]), variantPath[2], memberId, env));
      }
      if (memberId && request.method === "POST") {
        if (url.pathname === "/api/media/uploads") {
          const { authorizeMediaUpload } = await import("../services/media-response.server");
          return finish(await authorizeMediaUpload(request, memberId));
        }
        const completePath = /^\/api\/media\/uploads\/([^/]+)\/complete$/.exec(url.pathname);
        if (completePath) {
          const { confirmMediaUpload } = await import("../services/media-response.server");
          return finish(await confirmMediaUpload(request, decodeURIComponent(completePath[1]), memberId));
        }
      }
      // Keep resource permissions in the shared service, without running every
      // thumbnail through the RSC router after its session is already verified.
      const mediaPath = request.method === "GET" && /^\/api\/media\/([^/]+)$/.exec(url.pathname);
      if (mediaPath && memberId) {
        const { serveMedia } = await import("../services/media-read.server");
        return finish(await serveMedia(request, decodeURIComponent(mediaPath[1]), memberId, env));
      }
      const uploadPath = request.method === "PUT" && /^\/api\/media\/uploads\/([^/]+)\/content$/.exec(url.pathname);
      if (uploadPath && memberId) {
        const { serveMediaUpload } = await import("../services/media-response.server");
        return finish(await serveMediaUpload(request, decodeURIComponent(uploadPath[1]), memberId));
      }
      const serve = async () => {
        const { default: handler } = await import("vinext/server/app-router-entry");
        return handler.fetch(new Request(request, { headers: appHeaders }), env, ctx);
      };
      return finish(await (memberId ? runWithVerifiedSession({ token, database: env.DB, memberId, stats: sessionStats }, serve) : serve()));
    } catch (caught) {
      console.error(JSON.stringify({ type: "request_error", requestId, method: request.method, route: url.pathname, durationMs: Date.now() - startedAt, error: caught instanceof Error ? caught.name : "UnknownError" }));
      return finish(Response.json({ code: "INTERNAL_ERROR", message: "服务暂时不可用，请稍后重试。", requestId }, { status: 500, headers: { "cache-control": "no-store" } }), "internal");
    }
  },
  async scheduled(_controller: unknown, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(cleanExpiredOperationalData(env));
    ctx.waitUntil(import("../services/media-deletion.server").then(({ drainMediaDeletionQueue }) => drainMediaDeletionQueue(env)).then((result) => console.log(JSON.stringify({ type: "media_deletion_cleanup", ...result }))));
  },
};

async function cleanExpiredOperationalData(env: Env) {
  const pendingBefore = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const rateLimitBefore = Date.now() - 48 * 60 * 60 * 1000;
  const now = new Date().toISOString();
  const revokedSessionBefore = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
  const pending = await env.DB.prepare("SELECT id, object_key FROM media_assets WHERE status = 'pending' AND created_at < ? LIMIT 500").bind(pendingBefore).all<{ id: string; object_key: string }>();
  if (pending.results?.length) await env.MEDIA.delete(pending.results.map((asset) => asset.object_key));
  const statements = [
    env.DB.prepare("DELETE FROM rate_limits WHERE window_started_at < ?").bind(rateLimitBefore),
    env.DB.prepare("DELETE FROM member_sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)").bind(now, revokedSessionBefore),
  ];
  if (pending.results?.length) {
    for (let offset = 0; offset < pending.results.length; offset += 80) {
      const group = pending.results.slice(offset, offset + 80);
      const placeholders = group.map(() => "?").join(",");
      statements.push(env.DB.prepare(`DELETE FROM media_assets WHERE status = 'pending' AND id IN (${placeholders})`).bind(...group.map((asset) => asset.id)));
    }
  }
  const results = await env.DB.batch(statements);
  console.log(JSON.stringify({ type: "scheduled_cleanup", pendingMediaDeleted: pending.results?.length || 0, operations: results.length }));
}

export default worker;
