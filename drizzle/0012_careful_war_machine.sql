CREATE TABLE "coach_plan_sessions" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"day" date NOT NULL,
	"title" text NOT NULL,
	"kind" text NOT NULL,
	"target_min" integer,
	"target_zone" text,
	"notes" text,
	"status" text DEFAULT 'planned' NOT NULL,
	"rpe" smallint,
	"soreness" text,
	"exercise_id" text,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "coach_settings" ADD COLUMN "last_workout_push_id" text;--> statement-breakpoint
ALTER TABLE "coach_plan_sessions" ADD CONSTRAINT "coach_plan_sessions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "coach_plan_sessions_user_day" ON "coach_plan_sessions" USING btree ("user_id","day");