/**
 * The life of a checkout session as an explicit state machine. Every change
 * goes through `transition`, which refuses moves that make no sense (a
 * settled session can't go back to awaiting), so a bug or a replayed event
 * can't drag a payment into an impossible state.
 */

export type SessionState =
  | "open" // waiting for the customer to pick a token
  | "awaiting_payment" // quote shown, nothing seen on chain
  | "confirming" // payment seen, below confirmation depth
  | "paid" // confirmed and covers the price
  | "converting" // deposit mode: converting what arrived
  | "forwarding" // deposit mode: sending to the merchant
  | "settled" // merchant has the funds (wallet mode: at "paid")
  | "underpaid"
  | "expired"
  | "held" // flagged funds, waiting on review
  | "refunded"
  | "failed"; // needs a person: conversion or forward could not complete

export type SessionEvent =
  | "quote_issued"
  | "payment_seen"
  | "payment_confirmed"
  | "payment_reorged"
  | "conversion_started"
  | "conversion_done"
  | "forward_confirmed"
  | "window_closed_short"
  | "window_closed_empty"
  | "funds_flagged"
  | "review_released"
  | "refund_confirmed"
  | "pipeline_failed"
  | "settled_direct"; // wallet mode: the router already paid the merchant

const T: Partial<Record<SessionState, Partial<Record<SessionEvent, SessionState>>>> = {
  open: { quote_issued: "awaiting_payment", window_closed_empty: "expired" },
  awaiting_payment: {
    quote_issued: "awaiting_payment",
    payment_seen: "confirming",
    payment_confirmed: "paid",
    window_closed_empty: "expired",
    window_closed_short: "underpaid",
    funds_flagged: "held",
  },
  confirming: { payment_seen: "confirming", payment_confirmed: "paid", payment_reorged: "awaiting_payment", funds_flagged: "held", window_closed_short: "underpaid" },
  paid: { conversion_started: "converting", settled_direct: "settled", payment_reorged: "confirming", pipeline_failed: "failed", /* A protected payment that went back to its buyer. */ refund_confirmed: "refunded" },
  converting: { conversion_done: "forwarding", pipeline_failed: "failed" },
  forwarding: { forward_confirmed: "settled", pipeline_failed: "failed" },
  underpaid: { payment_confirmed: "paid", refund_confirmed: "refunded" },
  expired: { payment_seen: "confirming", payment_confirmed: "paid" }, // a late real payment is never lost
  held: { review_released: "confirming", refund_confirmed: "refunded" },
  failed: { conversion_started: "converting", conversion_done: "forwarding", refund_confirmed: "refunded" },
};

export class TransitionError extends Error {
  constructor(
    readonly from: SessionState,
    readonly event: SessionEvent,
  ) {
    super(`cannot apply ${event} to a session that is ${from}`);
    this.name = "TransitionError";
  }
}

export function transition(from: SessionState, event: SessionEvent): SessionState {
  const to = T[from]?.[event];
  if (!to) throw new TransitionError(from, event);
  return to;
}

export function canTransition(from: SessionState, event: SessionEvent): boolean {
  return T[from]?.[event] !== undefined;
}

export const TERMINAL: ReadonlySet<SessionState> = new Set(["settled", "refunded"]);
