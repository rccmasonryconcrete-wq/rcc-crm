import { pgTable, serial, text, integer, timestamp, boolean, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";

// One row per "Run Marketing Campaign" execution (manual button or the
// daily auto-run). Items (emails + social posts) hang off marketing_items.
export const marketingCampaignsTable = pgTable(
  "marketing_campaigns",
  {
    id: serial("id").primaryKey(),
    companyId: integer("company_id")
      .notNull()
      .references(() => companiesTable.id, { onDelete: "cascade" }),
    // Auto-incrementing per company; drives the Drive file name
    // "Marketing Campaign [N] - [YYYY-MM-DD]".
    campaignNumber: integer("campaign_number").notNull(),
    // YYYY-MM-DD (Eastern) the campaign was generated for.
    runDate: text("run_date").notNull(),
    // "manual" (Run button) or "auto" (scheduled daily run).
    source: text("source").notNull().default("manual"),
    // Google Drive archive state: "pending" | "saved" | "failed".
    driveStatus: text("drive_status").notNull().default("pending"),
    driveFileId: text("drive_file_id"),
    driveLink: text("drive_link"),
    driveError: text("drive_error"),
    // Which rotation angles this run used (for display/debugging).
    emailAngle: text("email_angle"),
    socialAngle: text("social_angle"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    companyCreatedIdx: index("marketing_campaigns_company_created_idx").on(
      t.companyId,
      t.createdAt.desc(),
    ),
  }),
);

// One row per generated piece of content awaiting human approval.
// kind = "email" (cold email to a prospect) or "social" (platform post).
// status lifecycle:
//   pending   → generated, awaiting Approve/Reject
//   sent      → email approved + sent via Outlook
//   published → social post approved + published via platform API
//   manual    → approved but must be copy-pasted manually (e.g. Instagram
//               rejecting text-only posts)
//   failed    → approved but the send/publish errored (Retry available)
//   rejected  → discarded by the reviewer
export const marketingItemsTable = pgTable(
  "marketing_items",
  {
    id: serial("id").primaryKey(),
    campaignId: integer("campaign_id")
      .notNull()
      .references(() => marketingCampaignsTable.id, { onDelete: "cascade" }),
    companyId: integer("company_id")
      .notNull()
      .references(() => companiesTable.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    // For kind="social": "instagram" | "facebook" | "linkedin".
    platform: text("platform"),
    // Prospect fields (kind="email").
    prospectCompany: text("prospect_company"),
    prospectContact: text("prospect_contact"),
    prospectLocation: text("prospect_location"),
    prospectEmail: text("prospect_email"),
    prospectDescription: text("prospect_description"),
    // Claude flags prospects it can't verify as real companies.
    lowConfidence: boolean("low_confidence").notNull().default(false),
    angle: text("angle"),
    subject: text("subject"),
    content: text("content").notNull(),
    hashtags: jsonb("hashtags").$type<string[]>().notNull().default([]),
    status: text("status").notNull().default("pending"),
    errorMessage: text("error_message"),
    // Stable machine code classifying the provider error behind errorMessage
    // (e.g. "outlook_suspended") so the frontend can show translated guidance
    // instead of the raw provider text. Null when unclassified.
    errorCode: text("error_code"),
    // Set by the Outlook reply-poll sweep when an inbox message from the
    // prospect's address arrives after the cold email was sent.
    repliedAt: timestamp("replied_at"),
    decidedAt: timestamp("decided_at"),
    publishedAt: timestamp("published_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    campaignIdx: index("marketing_items_campaign_idx").on(t.campaignId),
    companyStatusIdx: index("marketing_items_company_status_idx").on(t.companyId, t.status),
  }),
);

// Prospect contact log — every company Claude has ever sourced for this
// tenant, so the same business is never re-contacted. Rows are written at
// generation time (not send time) so even a rejected prospect isn't
// re-sourced the next day.
export const marketingProspectsTable = pgTable(
  "marketing_prospects",
  {
    id: serial("id").primaryKey(),
    companyId: integer("company_id")
      .notNull()
      .references(() => companiesTable.id, { onDelete: "cascade" }),
    companyName: text("company_name").notNull(),
    // Lower-cased, punctuation-stripped name used for dedupe matching.
    normalizedName: text("normalized_name").notNull(),
    email: text("email"),
    contactedAt: timestamp("contacted_at").notNull().defaultNow(),
  },
  (t) => ({
    companyNameIdx: uniqueIndex("marketing_prospects_company_name_idx").on(
      t.companyId,
      t.normalizedName,
    ),
  }),
);

// Server-side social platform OAuth tokens, encrypted at rest (AES-256-GCM,
// see api-server lib/marketingCrypto.ts). Never exposed to the client —
// the connections endpoint only reports connected/not + account label.
export const marketingTokensTable = pgTable(
  "marketing_tokens",
  {
    id: serial("id").primaryKey(),
    companyId: integer("company_id")
      .notNull()
      .references(() => companiesTable.id, { onDelete: "cascade" }),
    // "meta" (Facebook Page + Instagram Business, one Meta login covers
    // both) or "linkedin".
    platform: text("platform").notNull(),
    encryptedToken: text("encrypted_token").notNull(),
    // Platform-specific ids resolved at connect time: Facebook page id +
    // page token, Instagram business user id, LinkedIn organization URN.
    meta: jsonb("meta").$type<Record<string, string>>().notNull().default({}),
    accountLabel: text("account_label"),
    expiresAt: timestamp("expires_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    companyPlatformIdx: uniqueIndex("marketing_tokens_company_platform_idx").on(
      t.companyId,
      t.platform,
    ),
  }),
);

export type MarketingCampaign = typeof marketingCampaignsTable.$inferSelect;
export type NewMarketingCampaign = typeof marketingCampaignsTable.$inferInsert;
export type MarketingItem = typeof marketingItemsTable.$inferSelect;
export type NewMarketingItem = typeof marketingItemsTable.$inferInsert;
export type MarketingProspect = typeof marketingProspectsTable.$inferSelect;
export type MarketingToken = typeof marketingTokensTable.$inferSelect;
