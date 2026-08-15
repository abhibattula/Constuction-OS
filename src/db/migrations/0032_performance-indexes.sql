-- MAINTENANCE WINDOW NOTE (fix round 1, review finding 10): these 67
-- CREATE INDEX statements run WITHOUT CONCURRENTLY — each takes a SHARE
-- lock that blocks writes to its table for the duration of the build.
-- Acceptable as a one-time pre-launch migration on small tables; do NOT
-- inherit this pattern for post-launch index additions on hot tables —
-- those should be hand-written CREATE INDEX CONCURRENTLY migrations run
-- outside a transaction.
CREATE INDEX "audit_log_company_entity_action_at_idx" ON "audit_log" USING btree ("company_id","entity_type","action","at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_log_entity_id_idx" ON "audit_log" USING btree ("entity_id");--> statement-breakpoint
CREATE INDEX "audit_log_actor_user_id_idx" ON "audit_log" USING btree ("actor_user_id");--> statement-breakpoint
CREATE INDEX "customer_company_dedupe_fingerprint_idx" ON "customer" USING btree ("company_id","dedupe_fingerprint");--> statement-breakpoint
CREATE INDEX "property_company_id_idx" ON "property" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "property_customer_id_idx" ON "property" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "property_photo_company_id_idx" ON "property_photo" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "property_photo_property_id_idx" ON "property_photo" USING btree ("property_id");--> statement-breakpoint
CREATE INDEX "property_photo_uploaded_by_idx" ON "property_photo" USING btree ("uploaded_by");--> statement-breakpoint
CREATE INDEX "lead_company_deleted_created_idx" ON "lead" USING btree ("company_id","deleted_at","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "lead_company_stage_created_idx" ON "lead" USING btree ("company_id","stage","created_at" DESC NULLS LAST) WHERE "lead"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "lead_customer_id_idx" ON "lead" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "lead_property_id_idx" ON "lead" USING btree ("property_id");--> statement-breakpoint
CREATE INDEX "lead_assigned_user_id_idx" ON "lead" USING btree ("assigned_user_id");--> statement-breakpoint
CREATE INDEX "lead_created_by_idx" ON "lead" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "conversation_company_id_idx" ON "conversation" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "conversation_lead_id_idx" ON "conversation" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "message_company_id_idx" ON "message" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "message_conversation_created_idx" ON "message" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "message_twilio_sid_idx" ON "message" USING btree ("twilio_sid");--> statement-breakpoint
CREATE INDEX "measurement_report_company_id_idx" ON "measurement_report" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "measurement_report_property_id_idx" ON "measurement_report" USING btree ("property_id");--> statement-breakpoint
CREATE INDEX "measurement_report_entered_by_idx" ON "measurement_report" USING btree ("entered_by");--> statement-breakpoint
CREATE INDEX "measurement_report_verified_by_idx" ON "measurement_report" USING btree ("verified_by");--> statement-breakpoint
CREATE INDEX "assembly_company_id_idx" ON "assembly" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "assembly_item_company_id_idx" ON "assembly_item" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "assembly_item_assembly_id_idx" ON "assembly_item" USING btree ("assembly_id");--> statement-breakpoint
CREATE INDEX "assembly_item_price_book_item_id_idx" ON "assembly_item" USING btree ("price_book_item_id");--> statement-breakpoint
CREATE INDEX "price_book_item_company_lower_name_unit_idx" ON "price_book_item" USING btree ("company_id",lower("name"),"unit") WHERE "price_book_item"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "price_book_item_company_id_idx" ON "price_book_item" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "estimate_company_deleted_updated_idx" ON "estimate" USING btree ("company_id","deleted_at","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "estimate_property_id_idx" ON "estimate" USING btree ("property_id");--> statement-breakpoint
CREATE INDEX "estimate_lead_id_idx" ON "estimate" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "estimate_created_by_idx" ON "estimate" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "estimate_measurement_report_id_idx" ON "estimate" USING btree ("measurement_report_id");--> statement-breakpoint
CREATE INDEX "estimate_line_company_id_idx" ON "estimate_line" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "estimate_line_estimate_id_idx" ON "estimate_line" USING btree ("estimate_id");--> statement-breakpoint
CREATE INDEX "estimate_line_ai_event_id_idx" ON "estimate_line" USING btree ("ai_event_id");--> statement-breakpoint
CREATE INDEX "estimate_line_updated_by_idx" ON "estimate_line" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "proposal_company_id_idx" ON "proposal" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "proposal_estimate_id_idx" ON "proposal" USING btree ("estimate_id");--> statement-breakpoint
CREATE INDEX "proposal_lead_id_idx" ON "proposal" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "proposal_superseded_by_idx" ON "proposal" USING btree ("superseded_by");--> statement-breakpoint
CREATE INDEX "proposal_approved_by_idx" ON "proposal" USING btree ("approved_by");--> statement-breakpoint
CREATE INDEX "proposal_event_company_id_idx" ON "proposal_event" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "proposal_event_proposal_created_idx" ON "proposal_event" USING btree ("proposal_id","created_at");--> statement-breakpoint
CREATE INDEX "proposal_option_company_id_idx" ON "proposal_option" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "proposal_option_proposal_id_idx" ON "proposal_option" USING btree ("proposal_id");--> statement-breakpoint
CREATE INDEX "contract_company_id_idx" ON "contract" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "contract_proposal_id_idx" ON "contract" USING btree ("proposal_id");--> statement-breakpoint
CREATE INDEX "signature_record_company_id_idx" ON "signature_record" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "signature_record_contract_id_idx" ON "signature_record" USING btree ("contract_id");--> statement-breakpoint
CREATE INDEX "payment_company_id_idx" ON "payment" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "payment_contract_status_idx" ON "payment" USING btree ("contract_id","status");--> statement-breakpoint
CREATE INDEX "otp_challenge_company_id_idx" ON "otp_challenge" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "otp_challenge_proposal_id_idx" ON "otp_challenge" USING btree ("proposal_id");--> statement-breakpoint
CREATE INDEX "ai_event_company_kind_created_idx" ON "ai_event" USING btree ("company_id","kind","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_event_disposition_by_idx" ON "ai_event" USING btree ("disposition_by");--> statement-breakpoint
CREATE INDEX "job_actuals_company_id_idx" ON "job_actuals" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "job_actuals_estimate_id_idx" ON "job_actuals" USING btree ("estimate_id");--> statement-breakpoint
CREATE INDEX "job_actuals_estimate_line_id_idx" ON "job_actuals" USING btree ("estimate_line_id");--> statement-breakpoint
CREATE INDEX "notification_company_id_idx" ON "notification" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "notification_user_created_idx" ON "notification" USING btree ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "import_batch_company_id_idx" ON "import_batch" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "import_batch_created_by_idx" ON "import_batch" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "export_job_company_created_idx" ON "export_job" USING btree ("company_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "export_job_requested_by_idx" ON "export_job" USING btree ("requested_by");