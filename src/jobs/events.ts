/**
 * Background-job event name constants (Inngest). Naming: `domain/event.name`
 * (specs/001-estimate-to-cash/contracts/events.md). This file is the single
 * source of truth for event NAMES only — no consumers are wired here; each
 * event's producer/consumer functions land with the task that owns that
 * domain (webhooks: T018; the rest: later User Story tasks).
 *
 * Every payload carries `companyId` (tenancy context) and is idempotent on
 * `eventId` per the contract doc — enforce that at each call site when the
 * producer/consumer functions are written, not here (this file only names
 * events).
 */

/** Proves the Inngest wiring end to end (T017) — no domain meaning. */
export const HEALTH_EVENTS = {
  check: "app/health.check",
} as const;

/** contracts/events.md — one entry per row of the event table. */
export const DOMAIN_EVENTS = {
  lead: {
    created: "lead/created",
  },
  /**
   * `property/geocode.requested` (T023): async property geocode job
   * (src/jobs/geocode.ts). Not its own row in contracts/events.md — it is
   * the mechanism behind `lead/created`'s "1) geocode property" consumer
   * step (a later task, T059, sends this event as part of that pipeline).
   */
  property: {
    geocodeRequested: "property/geocode.requested",
  },
  sms: {
    inboundReceived: "sms/inbound.received",
    outboundRequested: "sms/outbound.requested",
  },
  measurement: {
    orderRequested: "measurement/order.requested",
    reportCompleted: "measurement/report.completed",
  },
  estimate: {
    draftRequested: "estimate/draft.requested",
    lineDisposed: "estimate/line.disposed",
  },
  /**
   * specs/002-estimating-core-gc-bidding/contracts/events.md: enqueued on
   * submit (and on an owner's re-send) when the delivery method is email.
   * The deadline sweep (`bid/package.deadline-passed`) is cron-triggered and
   * therefore has no event name here.
   */
  bid: {
    packageDeliver: "bid/package.deliver",
  },
  /**
   * specs/002-estimating-core-gc-bidding/contracts/events.md:
   * `compliance/document.expiring` is CRON-TRIGGERED (daily), like
   * `proposal/expiring.soon` above -- the name is here because the contract
   * names it and because a consumer that ever wants to be woken by one
   * should use this constant rather than a second spelling, not because
   * anything sends it today.
   */
  compliance: {
    documentExpiring: "compliance/document.expiring",
  },
  proposal: {
    sent: "proposal/sent",
    expiringSoon: "proposal/expiring.soon",
  },
  contract: {
    signed: "contract/signed",
  },
  payment: {
    succeeded: "payment/succeeded",
    failed: "payment/failed",
  },
  import: {
    batchUploaded: "import/batch.uploaded",
  },
  export: {
    requested: "export/requested",
  },
  ai: {
    dispositionRollup: "ai/disposition.rollup",
  },
} as const;

/**
 * Raw webhook intake events (T018) — one per provider, fired after a
 * verified payload is persisted to `webhook_events`. Named separately from
 * `DOMAIN_EVENTS` because they are transport-level ("a stripe webhook
 * arrived"), not domain-level ("a payment succeeded") — a later consumer
 * unpacks the persisted payload and fans out to the domain events above.
 */
export const WEBHOOK_EVENTS = {
  stripeReceived: "webhook/stripe.received",
  twilioReceived: "webhook/twilio.received",
  signReceived: "webhook/sign.received",
} as const;

export const EVENTS = {
  health: HEALTH_EVENTS,
  ...DOMAIN_EVENTS,
  webhook: WEBHOOK_EVENTS,
} as const;

type FlattenValues<T> = T extends string ? T : { [K in keyof T]: FlattenValues<T[K]> }[keyof T];

/** Union of every event name string this file declares. */
export type EventName = FlattenValues<typeof EVENTS>;
