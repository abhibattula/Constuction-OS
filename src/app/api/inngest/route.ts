/**
 * Background job execution endpoint (contracts/api.md: `POST /api/inngest`
 * — "Inngest / job delivery / background job execution endpoint"). Public
 * (see src/middleware.ts's PUBLIC_ROUTES): Inngest itself authenticates
 * these requests via the client's `signingKey` (src/jobs/client.ts), not
 * via this app's Clerk session.
 */
import { serve } from "inngest/next";
import { bidPackageDeadlinePassed, bidPackageDeliver } from "@/jobs/bidding";
import { complianceDocumentExpiring } from "@/jobs/compliance";
import { estimateDraft } from "@/jobs/estimate-draft";
import { exportBuild } from "@/jobs/export";
import { geocodeProperty } from "@/jobs/geocode";
import { healthCheck } from "@/jobs/health";
import { importMapping } from "@/jobs/import";
import { inngest } from "@/jobs/client";
import { leadCreated } from "@/jobs/lead-created";
import { paymentsWebhook } from "@/jobs/payments";
import { proposalExpirySweep, proposalExpiringSoon } from "@/jobs/proposal-expiry";
import { aiDispositionRollup } from "@/jobs/rollup";
import { signingFinalize } from "@/jobs/signing";
import { smsInboundReceived } from "@/jobs/sms";

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    healthCheck,
    geocodeProperty,
    estimateDraft,
    signingFinalize,
    paymentsWebhook,
    proposalExpiringSoon,
    proposalExpirySweep,
    leadCreated,
    smsInboundReceived,
    importMapping,
    exportBuild,
    aiDispositionRollup,
    bidPackageDeliver,
    bidPackageDeadlinePassed,
    complianceDocumentExpiring,
  ],
});
