"use client";
import { useState } from "react";
import { useClientReady } from "./useClientReady";
import { DeferredEditor } from "./DeferredEditor";
import { ItineraryActionIcon } from "./ItineraryActionIcon";
import { requestTripModalOpen, useExclusiveTripModal } from "./modal-events";
import type { ItineraryItemEditorProps } from "./ItineraryItemEditor";

const loadEditor = () => import("./ItineraryItemEditor").then(module => ({ default: module.ItineraryItemEditor }));
export function ItineraryItemControl(props: Omit<ItineraryItemEditorProps, "onClose">) {
  const ready = useClientReady();
  const [open, setOpen] = useState(false);
  const owner = `itinerary-editor:${props.item.id}`;
  useExclusiveTripModal(owner, () => setOpen(false));
  return <><button disabled={!ready} type="button" className="inline-edit-trigger itinerary-edit-icon" aria-label="编辑事项" title={`编辑${props.item.title}`} aria-haspopup="dialog" aria-expanded={open} onClick={() => { requestTripModalOpen(owner); setOpen(true); }}><ItineraryActionIcon kind="edit" size={17} /></button>
    {open && <DeferredEditor load={loadEditor} title="编辑事项" editorProps={{ ...props, onClose: () => setOpen(false) }} />}
  </>;
}
