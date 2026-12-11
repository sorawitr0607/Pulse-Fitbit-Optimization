CREATE TABLE "mobile_notifications" (
	"id" serial NOT NULL,
	"user_id" integer NOT NULL,
	"token_hash" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"url" text NOT NULL,
	"tag" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "mobile_notifications_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "mobile_push_devices" (
	"user_id" integer NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" bigint NOT NULL,
	"last_seen_at" bigint NOT NULL,
	"last_recovery_day" date,
	"last_sync_alert_day" date,
	"last_health_alert_day" date,
	CONSTRAINT "mobile_push_devices_user_id_token_hash_pk" PRIMARY KEY("user_id","token_hash"),
	CONSTRAINT "mobile_push_devices_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "notification_prefs" (
	"user_id" integer PRIMARY KEY NOT NULL,
	"morning" boolean DEFAULT true NOT NULL,
	"workout" boolean DEFAULT true NOT NULL,
	"health" boolean DEFAULT true NOT NULL,
	"bedtime" boolean DEFAULT false NOT NULL,
	"last_workout_push_id" text,
	"last_workout_push_at" bigint,
	"last_bedtime_day" date,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD COLUMN "last_health_alert_day" date;--> statement-breakpoint
ALTER TABLE "mobile_notifications" ADD CONSTRAINT "mobile_notifications_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_push_devices" ADD CONSTRAINT "mobile_push_devices_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_prefs" ADD CONSTRAINT "notification_prefs_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mobile_notifications_device" ON "mobile_notifications" USING btree ("user_id","token_hash","id");