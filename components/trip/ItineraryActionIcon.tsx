/** Small static outlines keep timeline actions independent of the shared icon bundle. */
export function ItineraryActionIcon({ kind, size = 16 }: { kind: "edit" | "up" | "down" | "more"; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {kind === "edit" && <><path d="m16 3 5 5-13 13H3v-5Z" /><path d="m14 5 5 5" /></>}
    {kind === "up" && <path d="M12 20V4m-6 6 6-6 6 6" />}
    {kind === "down" && <path d="M12 4v16m-6-6 6 6 6-6" />}
    {kind === "more" && <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>}
  </svg>;
}
