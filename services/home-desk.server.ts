import { tripCoverCardUrl } from "@/components/media/cover-url";
import { getRuntimeEnv } from "@/db";

export async function getHomeDesk(memberId: string) {
  const db = getRuntimeEnv().DB;
  const access = "a.deleted_at IS NULL AND (EXISTS (SELECT 1 FROM album_members am WHERE am.album_id=a.id AND am.member_id=?))";
  const [trips, cities, albums, photos] = await Promise.all([
    db.prepare(`SELECT t.id,t.slug,t.title,t.cover FROM trip_members tm
      JOIN trips t ON t.id=tm.trip_id WHERE tm.member_id=?
      ORDER BY t.created_at DESC,t.id LIMIT 8`).bind(memberId).all<{id:string;slug:string;title:string;cover:string|null}>(),
    db.prepare(`SELECT c.name,c.slug,c.center_lat AS lat,c.center_lng AS lng
      FROM trip_members tm JOIN trips t ON t.id=tm.trip_id
      JOIN trip_cities tc ON tc.trip_id=t.id JOIN cities c ON c.id=tc.city_id
      WHERE tm.member_id=? GROUP BY c.id
      ORDER BY MAX(t.created_at) DESC,MIN(tc.position),c.id`).bind(memberId).all<{name:string;slug:string;lat:number|null;lng:number|null}>(),
    db.prepare(`SELECT a.id,a.title,a.cover_media_asset_id AS cover FROM albums a WHERE ${access} ORDER BY a.updated_at DESC LIMIT 8`).bind(memberId).all<{id:string;title:string;cover:string|null}>(),
    db.prepare(`SELECT am.media_asset_id AS id,am.album_id AS albumId,a.title FROM album_media am JOIN albums a ON a.id=am.album_id JOIN media_assets ma ON ma.id=am.media_asset_id WHERE ${access} AND am.is_favorite=1 AND ma.status='ready' ORDER BY coalesce(am.captured_at,am.created_at) DESC,am.sort_order LIMIT 60`).bind(memberId).all<{id:string;albumId:string;title:string}>(),
  ]);
  return {
    memberId,
    trips:trips.results.map(t=>({id:t.id,title:t.title,cover:tripCoverCardUrl(t.cover),href:`/trips/${t.slug}/plan`})),
    cities:cities.results.map(c=>({name:c.name,lat:c.lat,lng:c.lng,href:`/cities/${c.slug}`})),
    albums:albums.results.map(a=>({id:a.id,title:a.title,cover:a.cover?`/api/media/${a.cover}?variant=card`:null,href:`/albums/${a.id}`})),
    // Ribbon photos occupy at most ~200 CSS pixels. Use the existing 480px
    // thumbnail; an absent 960px card can otherwise stream the full original.
    photos:photos.results.map(p=>({id:p.id,albumId:p.albumId,title:p.title,src:`/api/media/${p.id}?variant=thumb`,full:`/api/media/${p.id}?variant=display`,href:`/albums/${p.albumId}`})),
  };
}
