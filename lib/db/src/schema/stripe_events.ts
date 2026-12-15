import { pgTable, varchar, timestamp } from "drizzle-orm/pg-core";

export const stripeProcessedEventsTable = pgTable("stripe_processed_events", {
  stripeEventId: varchar("stripe_event_id", { length: 255 }).primaryKey(),
  processedAt: timestamp("processed_at", { withTimezone: true }).defaultNow().notNull(),
});
