/**
 * Weekly AI-disposition rollup wiring (T078, contracts/events.md
 * `ai/disposition.rollup`: "cron (weekly)"). The aggregation core lives in
 * src/modules/ai/rollup.ts (`runDispositionRollup`, directly testable —
 * same split every other job in this folder uses); this file is only the
 * Inngest registration. Runs Mondays 06:00 UTC, and ALSO answers the
 * `ai/disposition.rollup` event so an operator can trigger an off-schedule
 * rollup by sending the event by hand.
 */
import { runDispositionRollup } from "@/modules/ai/rollup";
import { inngest } from "./client";
import { DOMAIN_EVENTS } from "./events";

export const aiDispositionRollup = inngest.createFunction(
  {
    id: "ai-disposition-rollup",
    triggers: [{ cron: "0 6 * * 1" }, { event: DOMAIN_EVENTS.ai.dispositionRollup }],
  },
  async ({ logger }) => {
    const result = await runDispositionRollup();
    logger.info("ai-disposition-rollup: done", {
      computed: result.computedCompanyIds.length,
      failed: result.failedCompanyIds.length,
    });
    return result;
  },
);
