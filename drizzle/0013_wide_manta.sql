ALTER TABLE "coach_memories" DROP CONSTRAINT IF EXISTS "coach_memories_pkey";--> statement-breakpoint
ALTER TABLE "coach_plan_sessions" DROP CONSTRAINT IF EXISTS "coach_plan_sessions_pkey";--> statement-breakpoint
ALTER TABLE "coach_memories" ADD CONSTRAINT "coach_memories_user_id_id_pk" PRIMARY KEY("user_id","id");--> statement-breakpoint
ALTER TABLE "coach_plan_sessions" ADD CONSTRAINT "coach_plan_sessions_user_id_id_pk" PRIMARY KEY("user_id","id");
