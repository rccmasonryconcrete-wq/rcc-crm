// Classification of provider errors from the marketing email send path.
//
// Microsoft suspends outbound mail on flagged accounts and returns a raw
// error like "Account suspended. … WASCL UserAccount verdict is Suspend,
// ShowTierUpgrade". The CRM can't fix that (the user must verify the account
// in their Outlook inbox), but it CAN recognize the class of error and show
// translated guidance instead of the raw provider text. The stable code is
// stored alongside the raw message; the frontend maps codes to i18n strings.

/** Stable error codes stored in marketing_items.error_code. */
export type MarketingSendErrorCode = "outlook_suspended";

// Signatures seen in Microsoft Graph / Outlook suspension responses. WASCL
// ("Windows Azure Safety Compliance Layer") verdicts only appear on
// account-level suspensions, and the human-readable variants all include
// "account … suspended" phrasing.
const SUSPENSION_PATTERNS: RegExp[] = [
  /\bWASCL\b/i,
  /account\s+(?:is\s+|has\s+been\s+)?suspended/i,
  /verdict\s+is\s+Suspend/i,
];

/**
 * Classify a raw provider send error into a stable code, or null when the
 * error is unrecognized (the UI then shows a generic "send failed" heading
 * with the raw detail demoted to secondary text).
 */
export function classifyMarketingSendError(rawMessage: string): MarketingSendErrorCode | null {
  if (SUSPENSION_PATTERNS.some((re) => re.test(rawMessage))) return "outlook_suspended";
  return null;
}
