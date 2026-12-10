DELETE FROM "threads" t
USING (
  SELECT "id", ROW_NUMBER() OVER (PARTITION BY "project_id", "thread_key" ORDER BY "updated_at" DESC, "id" DESC) AS rn
  FROM "threads"
  WHERE "channel_id" IS NULL
) d
WHERE t."id" = d."id" AND d.rn > 1;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "threads_key_null_channel_uq" ON "threads" USING btree ("project_id", "thread_key") WHERE "channel_id" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "evaluations_active_null_channel_uq" ON "evaluations" USING btree ("project_id", "thread_key") WHERE "channel_id" IS NULL AND "status" IN ('queued', 'running');
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "session_turns_running_ticket_uq" ON "session_turns" USING btree ("ticket_id") WHERE "ticket_id" IS NOT NULL AND "status" = 'running';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tickets_project_stage_updated_idx" ON "tickets" USING btree ("project_id", "stage", "updated_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tickets_project_bot_idx" ON "tickets" USING btree ("project_id", "bot_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "session_turns_project_bot_idx" ON "session_turns" USING btree ("project_id", "bot_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "session_turns_running_heartbeat_idx" ON "session_turns" USING btree ("status", "heartbeat_at") WHERE "status" = 'running';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "room_messages_project_room_time_idx" ON "room_messages" USING btree ("project_id", "room_id", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "turn_events_project_time_idx" ON "turn_events" USING btree ("project_id", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "triggers_scope_pending_idx" ON "triggers" USING btree ("project_id", "channel_id", "thread_key", "created_at") WHERE "disposition" = 'pending';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "auth_sessions_expires_idx" ON "auth_sessions" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "webhook_deliveries_created_idx" ON "webhook_deliveries" USING btree ("created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outbox_project_created_idx" ON "outbox_events" USING btree ("project_id", "created_at" DESC);
