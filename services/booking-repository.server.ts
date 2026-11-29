import { and, eq, inArray } from "drizzle-orm";
import { getDb, getRuntimeEnv } from "../db/index.ts";
import { bookingCostAllocationRecords, bookingCostLineRecords, bookingRecords, placeRecords, tripCityRecords, tripMemberRecords, tripRecords } from "../db/schema.ts";
import { assertCurrency, assertLocalDate, assertMinorAmount, assertTimezone, assertUtcInstant, stableEqualSplit, validateCustomAllocations } from "./planning-domain.mjs";
import type { AllocationMode, BookingStatus, BookingTemporalKind, BookingType, MoneyAllocation } from "../models/planning.ts";

export type CreateBookingInput = {
  tripId: string;
  type: BookingType;
  status: BookingStatus;
  title: string;
  temporalKind: BookingTemporalKind;
  provider?: string | null;
  startAt?: string | null;
  endAt?: string | null;
  startDateLocal?: string | null;
  endDateLocal?: string | null;
  timezone?: string | null;
  placeId?: string | null;
  originPlaceId?: string | null;
  destinationPlaceId?: string | null;
  originLabel?: string | null;
  destinationLabel?: string | null;
  totalAmountMinor?: number | null;
  currency?: string | null;
  bookingReference?: string | null;
  notes?: string | null;
  protected?: boolean;
  participantMemberIds?: string[];
};

function validateBookingTime(input: CreateBookingInput) {
  assertUtcInstant(input.startAt ?? null, "start_at"); assertUtcInstant(input.endAt ?? null, "end_at");
  assertLocalDate(input.startDateLocal ?? null, "start_date"); assertLocalDate(input.endDateLocal ?? null, "end_date");
  assertTimezone(input.timezone ?? null);
  if (input.temporalKind === "date_range" && (!input.startDateLocal || !input.endDateLocal)) throw new Error("BOOKING_DATE_RANGE_REQUIRED");
  if (input.temporalKind !== "date_range" && !input.startAt && !input.startDateLocal) throw new Error("BOOKING_START_REQUIRED");
  if (input.endAt && input.startAt && Date.parse(input.endAt) <= Date.parse(input.startAt)) throw new Error("INVALID_BOOKING_RANGE");
  if (input.endDateLocal && input.startDateLocal && input.endDateLocal < input.startDateLocal) throw new Error("INVALID_BOOKING_DATE_RANGE");
}

export async function createBooking(input: CreateBookingInput, actorMemberId: string) {
  if (!["flight", "hotel", "train", "ticket", "other"].includes(input.type)) throw new Error("INVALID_BOOKING_TYPE");
  if (!["tentative", "confirmed", "cancelled"].includes(input.status)) throw new Error("INVALID_BOOKING_STATUS");
  if (!input.title.trim()) throw new Error("BOOKING_TITLE_REQUIRED");
  validateBookingTime(input);
  if (input.totalAmountMinor != null) assertMinorAmount(input.totalAmountMinor, "total_amount");
  if (input.currency != null) assertCurrency(input.currency);
  if ((input.totalAmountMinor == null) !== (input.currency == null)) throw new Error("BOOKING_MONEY_INCOMPLETE");
  const db = getDb();
  if (!(await db.select({ id: tripRecords.id }).from(tripRecords).where(eq(tripRecords.id, input.tripId)).limit(1))[0]) throw new Error("TRIP_NOT_FOUND");
  const participants = [...new Set(input.participantMemberIds ?? [])];
  if (participants.length) {
    const valid = await db.select({ id: tripMemberRecords.memberId }).from(tripMemberRecords).where(and(eq(tripMemberRecords.tripId, input.tripId), inArray(tripMemberRecords.memberId, participants)));
    if (valid.length !== participants.length) throw new Error("BOOKING_PARTICIPANT_NOT_IN_TRIP");
  }
  const placeIds = [...new Set([input.placeId, input.originPlaceId, input.destinationPlaceId].filter((id): id is string => Boolean(id)))];
  if (placeIds.length) {
    const valid = await db.select({ id: placeRecords.id, cityId: placeRecords.cityId }).from(placeRecords).where(inArray(placeRecords.id, placeIds));
    if (valid.length !== placeIds.length) throw new Error("BOOKING_PLACE_NOT_FOUND");
    // TripCity is derived from real Places. Generic Trips do not need to be
    // preconfigured with a city before adding a hotel, airport, or station.
    for (const cityId of [...new Set(valid.map((place) => place.cityId))]) {
      await db.insert(tripCityRecords).values({ tripId: input.tripId, cityId, position: 999 }).onConflictDoNothing();
    }
  }
  const id = crypto.randomUUID(), now = new Date().toISOString();
  const d1 = getRuntimeEnv().DB;
  const statements = [d1.prepare("INSERT INTO bookings (id, trip_id, type, status, title, provider, temporal_kind, start_at, end_at, start_date_local, end_date_local, timezone, place_id, origin_place_id, destination_place_id, origin_label, destination_label, total_amount_minor, currency, booking_reference, notes, protected, created_by_member_id, updated_by_member_id, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)").bind(id, input.tripId, input.type, input.status, input.title.trim(), input.provider ?? null, input.temporalKind, input.startAt ?? null, input.endAt ?? null, input.startDateLocal ?? null, input.endDateLocal ?? null, input.timezone ?? null, input.placeId ?? null, input.originPlaceId ?? null, input.destinationPlaceId ?? null, input.originLabel?.trim() || null, input.destinationLabel?.trim() || null, input.totalAmountMinor ?? null, input.currency ?? null, input.bookingReference ?? null, input.notes ?? null, input.protected ? 1 : 0, actorMemberId, actorMemberId, now, now)];
  for (const memberId of participants) statements.push(d1.prepare("INSERT INTO booking_participants (booking_id, member_id, role, created_at) VALUES (?, ?, 'covered', ?)").bind(id, memberId, now));
  await d1.batch(statements);
  return (await db.select().from(bookingRecords).where(eq(bookingRecords.id, id)).limit(1))[0];
}

export async function createBookingCostLine(input: { bookingId: string; title: string; serviceStartDate?: string | null; serviceEndDate?: string | null; amountMinor: number; currency: string; allocationMode: AllocationMode; sortOrder: number; notes?: string | null }) {
  assertMinorAmount(input.amountMinor); assertCurrency(input.currency); assertLocalDate(input.serviceStartDate ?? null); assertLocalDate(input.serviceEndDate ?? null);
  if (input.serviceStartDate && input.serviceEndDate && input.serviceEndDate < input.serviceStartDate) throw new Error("INVALID_COST_LINE_DATE_RANGE");
  if (!Number.isSafeInteger(input.sortOrder) || input.sortOrder < 0) throw new Error("INVALID_SORT_ORDER");
  const now = new Date().toISOString(), id = crypto.randomUUID();
  await getDb().insert(bookingCostLineRecords).values({ id, ...input, serviceStartDate: input.serviceStartDate ?? null, serviceEndDate: input.serviceEndDate ?? null, notes: input.notes ?? null, createdAt: now, updatedAt: now });
  return (await getDb().select().from(bookingCostLineRecords).where(eq(bookingCostLineRecords.id, id)).limit(1))[0];
}

export async function replaceCostAllocations(costLineId: string, allocationsOrMemberIds: MoneyAllocation[] | string[]) {
  const db = getDb();
  const line = (await db.select({ line: bookingCostLineRecords, tripId: bookingRecords.tripId }).from(bookingCostLineRecords).innerJoin(bookingRecords, eq(bookingRecords.id, bookingCostLineRecords.bookingId)).where(eq(bookingCostLineRecords.id, costLineId)).limit(1))[0];
  if (!line) throw new Error("COST_LINE_NOT_FOUND");
  if (line.line.allocationMode === "equal" && !allocationsOrMemberIds.every((value) => typeof value === "string")) throw new Error("INVALID_EQUAL_ALLOCATION_INPUT");
  if (line.line.allocationMode === "custom" && !allocationsOrMemberIds.every((value) => typeof value === "object" && value !== null && "memberId" in value && "amountMinor" in value)) throw new Error("INVALID_CUSTOM_ALLOCATION_INPUT");
  const allocations: MoneyAllocation[] = line.line.allocationMode === "equal"
    ? stableEqualSplit(line.line.amountMinor, allocationsOrMemberIds as string[])
    : validateCustomAllocations(line.line.amountMinor, allocationsOrMemberIds as MoneyAllocation[]);
  const memberIds = allocations.map((allocation) => allocation.memberId);
  const valid = await db.select({ id: tripMemberRecords.memberId }).from(tripMemberRecords).where(and(eq(tripMemberRecords.tripId, line.tripId), inArray(tripMemberRecords.memberId, memberIds)));
  if (valid.length !== memberIds.length) throw new Error("ALLOCATION_MEMBER_NOT_IN_TRIP");
  const now = new Date().toISOString(), d1 = getRuntimeEnv().DB;
  const statements = [d1.prepare("DELETE FROM booking_cost_allocations WHERE cost_line_id = ?").bind(costLineId)];
  for (const allocation of allocations) statements.push(d1.prepare("INSERT INTO booking_cost_allocations (id, cost_line_id, member_id, amount_minor, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), costLineId, allocation.memberId, allocation.amountMinor, allocation.notes ?? null, now, now));
  await d1.batch(statements);
  return db.select().from(bookingCostAllocationRecords).where(eq(bookingCostAllocationRecords.costLineId, costLineId));
}

export async function deleteBooking(id: string, options: { hard?: boolean } = {}) {
  const db = getDb();
  const booking = (await db.select().from(bookingRecords).where(eq(bookingRecords.id, id)).limit(1))[0];
  if (!booking) return false;
  if (options.hard && (booking.status === "confirmed" || booking.protected)) throw new Error("BOOKING_HARD_DELETE_PROTECTED");
  if (options.hard) await db.delete(bookingRecords).where(eq(bookingRecords.id, id));
  else await db.update(bookingRecords).set({ deletedAt: new Date().toISOString(), status: "cancelled", updatedAt: new Date().toISOString() }).where(eq(bookingRecords.id, id));
  return true;
}

export type UpdateBookingInput = {
  title?: string;
  provider?: string | null;
  status?: BookingStatus;
  startAt?: string | null;
  endAt?: string | null;
  startDateLocal?: string | null;
  endDateLocal?: string | null;
  totalAmountMinor?: number | null;
  currency?: string | null;
  bookingReference?: string | null;
  notes?: string | null;
  placeId?: string | null;
  originPlaceId?: string | null;
  destinationPlaceId?: string | null;
  originLabel?: string | null;
  destinationLabel?: string | null;
  /** Replace the people who use this order; this is independent of cost allocations. */
  participantMemberIds?: string[];
  /** Replace one or more cost-line splits. Equal lines accept memberIds; custom lines accept allocations. */
  costLineAllocations?: Array<{ costLineId: string; allocationMode?: AllocationMode; memberIds?: string[]; allocations?: MoneyAllocation[] }>;
};

/**
 * Booking is the order truth. Cost allocations are never silently changed when
 * an order amount is edited; callers must resolve an unbalanced split first.
 */
export async function updateBooking(id: string, input: UpdateBookingInput, actorMemberId: string, expectedTripSlug?: string) {
  const db = getDb();
  const booking = (await db.select().from(bookingRecords).where(eq(bookingRecords.id, id)).limit(1))[0];
  if (!booking) throw new Error("BOOKING_NOT_FOUND");
  if (expectedTripSlug) {
    const trip = (await db.select({ slug: tripRecords.slug }).from(tripRecords).where(eq(tripRecords.id, booking.tripId)).limit(1))[0];
    if (!trip || trip.slug !== expectedTripSlug) throw new Error("BOOKING_NOT_IN_TRIP");
  }
  const membership = (await db.select({ memberId: tripMemberRecords.memberId }).from(tripMemberRecords).where(and(eq(tripMemberRecords.tripId, booking.tripId), eq(tripMemberRecords.memberId, actorMemberId))).limit(1))[0];
  if (!membership) throw new Error("TRIP_MEMBER_REQUIRED");
  const nextAmount = input.totalAmountMinor === undefined ? booking.totalAmountMinor : input.totalAmountMinor;
  if (nextAmount != null) assertMinorAmount(nextAmount, "total_amount");
  const nextCurrency = input.currency === undefined ? booking.currency : input.currency;
  if (nextCurrency != null) assertCurrency(nextCurrency);
  if ((nextAmount == null) !== (nextCurrency == null)) throw new Error("BOOKING_MONEY_INCOMPLETE");
  if (input.title !== undefined && !input.title.trim()) throw new Error("BOOKING_TITLE_REQUIRED");
  if (input.status !== undefined && !["tentative", "confirmed", "cancelled"].includes(input.status)) throw new Error("INVALID_BOOKING_STATUS");
  const nextStartAt = input.startAt === undefined ? booking.startAt : input.startAt;
  const nextEndAt = input.endAt === undefined ? booking.endAt : input.endAt;
  const nextStartDate = input.startDateLocal === undefined ? booking.startDateLocal : input.startDateLocal;
  const nextEndDate = input.endDateLocal === undefined ? booking.endDateLocal : input.endDateLocal;
  assertUtcInstant(nextStartAt, "start_at");
  assertUtcInstant(nextEndAt, "end_at");
  assertLocalDate(nextStartDate, "start_date");
  assertLocalDate(nextEndDate, "end_date");
  if (nextEndAt && nextStartAt && Date.parse(nextEndAt) <= Date.parse(nextStartAt)) throw new Error("INVALID_BOOKING_RANGE");
  if (nextEndDate && nextStartDate && nextEndDate < nextStartDate) throw new Error("INVALID_BOOKING_DATE_RANGE");
  const nextPlaceId = input.placeId === undefined ? booking.placeId : input.placeId;
  const nextOriginPlaceId = input.originPlaceId === undefined ? booking.originPlaceId : input.originPlaceId;
  const nextDestinationPlaceId = input.destinationPlaceId === undefined ? booking.destinationPlaceId : input.destinationPlaceId;
  const nextOriginLabel = input.originLabel === undefined ? booking.originLabel : (input.originLabel?.trim() || null);
  const nextDestinationLabel = input.destinationLabel === undefined ? booking.destinationLabel : (input.destinationLabel?.trim() || null);
  const placeIds = [...new Set([nextPlaceId, nextOriginPlaceId, nextDestinationPlaceId].filter((value): value is string => Boolean(value)))];
  if (placeIds.length) {
    const valid = await db.select({ id: placeRecords.id }).from(placeRecords).where(inArray(placeRecords.id, placeIds));
    if (valid.length !== placeIds.length) throw new Error("BOOKING_PLACE_NOT_FOUND");
  }
  let nextParticipantIds: string[] | undefined;
  if (input.participantMemberIds !== undefined) {
    nextParticipantIds = [...new Set(input.participantMemberIds.map(String))];
    if (nextParticipantIds.length) {
      const valid = await db.select({ id: tripMemberRecords.memberId }).from(tripMemberRecords).where(and(eq(tripMemberRecords.tripId, booking.tripId), inArray(tripMemberRecords.memberId, nextParticipantIds)));
      if (valid.length !== nextParticipantIds.length) throw new Error("BOOKING_PARTICIPANT_NOT_IN_TRIP");
    }
  }
  const lineRows = await db.select({ line: bookingCostLineRecords, allocation: bookingCostAllocationRecords }).from(bookingCostLineRecords).leftJoin(bookingCostAllocationRecords, eq(bookingCostAllocationRecords.costLineId, bookingCostLineRecords.id)).where(eq(bookingCostLineRecords.bookingId, booking.id));
  const linesById = new Map<string, { line: typeof bookingCostLineRecords.$inferSelect; allocations: MoneyAllocation[] }>();
  for (const row of lineRows) {
    const current = linesById.get(row.line.id) || { line: row.line, allocations: [] };
    if (row.allocation) current.allocations.push({ memberId: row.allocation.memberId, amountMinor: row.allocation.amountMinor, notes: row.allocation.notes });
    linesById.set(row.line.id, current);
  }
  const normalizedCostUpdates = new Map<string, MoneyAllocation[]>();
  const normalizedCostLineAmounts = new Map<string, number>();
  const normalizedCostLineModes = new Map<string, AllocationMode>();
  if (input.costLineAllocations !== undefined) {
    const seen = new Set<string>();
    for (const update of input.costLineAllocations) {
      if (!update || typeof update.costLineId !== "string" || seen.has(update.costLineId)) throw new Error("INVALID_COST_LINE_ALLOCATION_INPUT");
      seen.add(update.costLineId);
      const storedLine = linesById.get(update.costLineId);
      if (!storedLine) throw new Error("COST_LINE_NOT_IN_BOOKING");
      const allocationMode = update.allocationMode ?? storedLine.line.allocationMode;
      if (allocationMode !== "equal" && allocationMode !== "custom") throw new Error("INVALID_ALLOCATION_MODE");
      const lineAmount = nextAmount !== booking.totalAmountMinor && linesById.size === 1 ? nextAmount : storedLine.line.amountMinor;
      if (lineAmount == null) throw new Error("COST_ALLOCATION_UNBALANCED");
      const allocations = allocationMode === "equal"
        ? stableEqualSplit(lineAmount, [...new Set((update.memberIds || []).map(String))])
        : validateCustomAllocations(lineAmount, (update.allocations || []).map((allocation) => ({ memberId: String(allocation.memberId), amountMinor: allocation.amountMinor, notes: allocation.notes })));
      const memberIds = allocations.map((allocation) => allocation.memberId);
      const valid = memberIds.length ? await db.select({ id: tripMemberRecords.memberId }).from(tripMemberRecords).where(and(eq(tripMemberRecords.tripId, booking.tripId), inArray(tripMemberRecords.memberId, memberIds))) : [];
      if (valid.length !== memberIds.length) throw new Error("ALLOCATION_MEMBER_NOT_IN_TRIP");
      normalizedCostUpdates.set(update.costLineId, allocations);
      normalizedCostLineModes.set(update.costLineId, allocationMode);
      if (lineAmount !== storedLine.line.amountMinor) normalizedCostLineAmounts.set(update.costLineId, lineAmount);
    }
  }
  if (nextAmount !== booking.totalAmountMinor && linesById.size) {
    // A booking editor changes the order total, not individual cost lines. A
    // single cost line can therefore be updated safely in one transaction. A
    // multi-line booking (for example the two hotel stay segments) must still
    // be edited through its explicit cost-line editor so we never guess which
    // line the user intended to change.
    if (nextAmount == null || linesById.size !== 1) throw new Error("COST_ALLOCATION_UNBALANCED");
    const [lineId, row] = [...linesById.entries()][0];
    if (normalizedCostUpdates.has(lineId)) {
      normalizedCostLineAmounts.set(lineId, nextAmount);
    } else {
    const currentTotal = row.allocations.reduce((sum, allocation) => sum + allocation.amountMinor, 0);
    if (currentTotal !== row.line.amountMinor) throw new Error(`COST_ALLOCATION_UNBALANCED:${currentTotal}`);
    let updatedAllocations: MoneyAllocation[];
    if (row.line.allocationMode === "equal") {
      updatedAllocations = stableEqualSplit(nextAmount, row.allocations.map((allocation) => allocation.memberId));
    } else {
      if (row.line.amountMinor === 0 && nextAmount !== 0) throw new Error("COST_ALLOCATION_UNBALANCED");
      const sorted = [...row.allocations].sort((a, b) => a.memberId.localeCompare(b.memberId));
      const base = sorted.map((allocation) => ({ ...allocation, amountMinor: Math.floor((allocation.amountMinor * nextAmount) / row.line.amountMinor) }));
      let remainder = nextAmount - base.reduce((sum, allocation) => sum + allocation.amountMinor, 0);
      for (const allocation of base) { if (remainder <= 0) break; allocation.amountMinor += 1; remainder -= 1; }
      updatedAllocations = base;
    }
    normalizedCostUpdates.set(lineId, updatedAllocations);
    normalizedCostLineAmounts.set(lineId, nextAmount);
    }
  }
  if (nextAmount !== booking.totalAmountMinor || normalizedCostUpdates.size) {
    const allocated = [...linesById.entries()].reduce((sum, [lineId, row]) => sum + (normalizedCostUpdates.get(lineId) || row.allocations).reduce((lineSum, allocation) => lineSum + allocation.amountMinor, 0), 0);
    if (linesById.size && allocated !== (nextAmount ?? 0)) throw new Error(`COST_ALLOCATION_UNBALANCED:${allocated}`);
  }
  const now = new Date().toISOString();
  const d1 = getRuntimeEnv().DB;
  const statements = [d1.prepare("UPDATE bookings SET title = ?, provider = ?, status = ?, start_at = ?, end_at = ?, start_date_local = ?, end_date_local = ?, total_amount_minor = ?, currency = ?, booking_reference = ?, notes = ?, place_id = ?, origin_place_id = ?, destination_place_id = ?, origin_label = ?, destination_label = ?, updated_at = ?, updated_by_member_id = ? WHERE id = ?").bind(
    input.title === undefined ? booking.title : input.title.trim(), input.provider === undefined ? booking.provider : input.provider, input.status === undefined ? booking.status : input.status, nextStartAt, nextEndAt, nextStartDate, nextEndDate, nextAmount, nextCurrency, input.bookingReference === undefined ? booking.bookingReference : input.bookingReference, input.notes === undefined ? booking.notes : input.notes, nextPlaceId, nextOriginPlaceId, nextDestinationPlaceId, nextOriginLabel, nextDestinationLabel, now, actorMemberId, id)];
  if (nextParticipantIds !== undefined) {
    statements.push(d1.prepare("DELETE FROM booking_participants WHERE booking_id = ?").bind(id));
    for (const memberId of nextParticipantIds) statements.push(d1.prepare("INSERT INTO booking_participants (booking_id, member_id, role, created_at) VALUES (?, ?, 'covered', ?)").bind(id, memberId, now));
  }
  for (const [costLineId, allocations] of normalizedCostUpdates) {
    if (normalizedCostLineAmounts.has(costLineId)) statements.push(d1.prepare("UPDATE booking_cost_lines SET amount_minor = ?, updated_at = ? WHERE id = ?").bind(normalizedCostLineAmounts.get(costLineId), now, costLineId));
    if (normalizedCostLineModes.has(costLineId)) statements.push(d1.prepare("UPDATE booking_cost_lines SET allocation_mode = ?, updated_at = ? WHERE id = ?").bind(normalizedCostLineModes.get(costLineId), now, costLineId));
    statements.push(d1.prepare("DELETE FROM booking_cost_allocations WHERE cost_line_id = ?").bind(costLineId));
    for (const allocation of allocations) statements.push(d1.prepare("INSERT INTO booking_cost_allocations (id, cost_line_id, member_id, amount_minor, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), costLineId, allocation.memberId, allocation.amountMinor, allocation.notes ?? null, now, now));
  }
  await d1.batch(statements);
  return (await db.select().from(bookingRecords).where(eq(bookingRecords.id, id)).limit(1))[0];
}
