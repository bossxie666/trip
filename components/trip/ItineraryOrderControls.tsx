"use client";
import { useEffect, useRef, useState } from "react";
import { ItineraryActionIcon } from "./ItineraryActionIcon";
import { useWorkspaceNavigation } from "./useWorkspaceNavigation";

export function ItineraryOrderControls({ slug, dayId, itemId, itemIds, locked }: { slug: string; dayId: string; itemId: string; itemIds: string[]; locked: boolean }) {
  const { refreshWorkspace } = useWorkspaceNavigation();
  const [busy, setBusy] = useState(false), index = itemIds.indexOf(itemId);
  const [error, setError] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuBelow, setMenuBelow] = useState(false);
  const menu = useRef<HTMLDetailsElement>(null);
  const submitting = useRef(false);
  useEffect(() => {
    if (!menuOpen) return;
    const close = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target) && menu.current) menu.current.open = false;
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !menu.current?.open) return;
      event.preventDefault();
      menu.current.open = false;
      menu.current.querySelector("summary")?.focus();
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", escape); };
  }, [menuOpen]);
  async function move(delta: number) {
    const target = index + delta; if (locked || index < 0 || target < 0 || target >= itemIds.length || submitting.current) return;
    submitting.current = true;
    const next = [...itemIds]; [next[index], next[target]] = [next[target], next[index]]; setBusy(true); setError("");
    try {
      const response = await fetch(`/api/trips/${encodeURIComponent(slug)}/plan/items`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ dayId, orderedItemIds: next }) });
      if (!response.ok) throw new Error("排序失败，请重试。");
      if (menu.current) menu.current.open = false;
      refreshWorkspace();
    } catch { setError("排序失败，请重试。"); }
    finally { submitting.current = false; setBusy(false); }
  }
  const actions = (mobile: boolean) => <>
    <button type="button" aria-label="上移" title="上移" disabled={locked || busy || index <= 0} onClick={() => void move(-1)}><ItineraryActionIcon kind="up" />{mobile && <span>上移</span>}</button>
    <button type="button" aria-label="下移" title="下移" disabled={locked || busy || index < 0 || index >= itemIds.length - 1} onClick={() => void move(1)}><ItineraryActionIcon kind="down" />{mobile && <span>下移</span>}</button>
  </>;
  return <div className="item-order-controls" role="group" aria-label="调整行程顺序" aria-busy={busy || undefined}>
    <div className="item-order-desktop">{actions(false)}</div>
    <details ref={menu} className="item-order-mobile" data-placement={menuBelow ? "below" : "above"} onToggle={event => {
      const element = event.currentTarget;
      setMenuOpen(element.open);
      if (element.open) setMenuBelow((element.querySelector("summary")?.getBoundingClientRect().top ?? 0) < 116);
    }}>
      <summary aria-label="更多行程操作" title="更多行程操作"><ItineraryActionIcon kind="more" size={18} /></summary>
      <div className="item-order-popover">{actions(true)}</div>
    </details>
    {error && <small className="item-order-error" role="alert">{error}</small>}
  </div>;
}
