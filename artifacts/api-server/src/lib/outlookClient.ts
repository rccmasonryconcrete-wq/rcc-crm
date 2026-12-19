import { ReplitConnectors } from "@replit/connectors-sdk";
import { getCompanyEmailIdentity } from "./companyEmail";

/**
 * All Microsoft Graph calls go through the Replit connectors SDK proxy,
 * which resolves repl identity, injects the OAuth token, and refreshes it
 * automatically. Never cache clients or tokens here — the SDK handles
 * expiry per request.
 */
async function outlookGraphFetch(
  path: string,
  options?: { method?: string; body?: unknown },
): Promise<Response> {
  const connectors = new ReplitConnectors();
  let res: Response;
  try {
    res = await connectors.proxy("outlook", path, {
      method: options?.method ?? "GET",
      body: options?.body,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Outlook not connected. Please connect your Microsoft Outlook account in Replit integrations. (${msg})`,
    );
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new Error(`Outlook request failed (${res.status} ${path}): ${detail}`);
  }
  return res;
}

/**
 * Resend (resend.com) sends email on any host. It is used whenever
 * RESEND_API_KEY and EMAIL_FROM are set; otherwise the Replit Outlook
 * connection is tried as before.
 *   EMAIL_FROM  an address on a domain verified in Resend, e.g. updates@rcccrm.com
 */
function resendConfig(): { key: string; from: string } | null {
  const key = (process.env.RESEND_API_KEY ?? "").trim();
  const from = (process.env.EMAIL_FROM ?? "").trim();
  return key && from ? { key, from } : null;
}

async function sendViaResend(
  config: { key: string; from: string },
  msg: {
    to: string;
    subject: string;
    html: string;
    displayName: string | null;
    replyTo: string | null;
    attachments?: { name: string; contentBytes: string; contentType: string }[];
  },
): Promise<void> {
  // Names come from company settings: keep them from breaking out of the
  // quoted display name.
  const name = (msg.displayName ?? "").replace(/["\\<>\r\n]/g, "").trim();
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${config.key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: name ? `"${name}" <${config.from}>` : config.from,
      to: [msg.to],
      subject: msg.subject.replace(/[\r\n]+/g, " "),
      html: msg.html,
      ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
      ...(msg.attachments?.length
        ? {
            attachments: msg.attachments.map((a) => ({
              filename: a.name,
              content: a.contentBytes,
              content_type: a.contentType,
            })),
          }
        : {}),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new Error(`Email could not be sent (${res.status}): ${detail}`);
  }
}

export async function sendOutlookEmail(opts: {
  to: string;
  subject: string;
  html: string;
  attachments?: { name: string; contentBytes: string; contentType: string }[];
  /**
   * If provided, the company's configured contact email is added as
   * Reply-To and its display name is used so customer replies go back
   * to the tenant rather than the shared Outlook mailbox.
   */
  companyId?: number | null;
  /** Optional explicit override for the Reply-To address. */
  replyTo?: string;
  /** Optional explicit override for the From display name. */
  fromDisplayName?: string;
}): Promise<void> {
  let replyTo = opts.replyTo ?? null;
  let displayName = opts.fromDisplayName ?? null;
  if ((!replyTo || !displayName) && opts.companyId != null) {
    const identity = await getCompanyEmailIdentity(opts.companyId);
    if (!replyTo && identity.email) replyTo = identity.email;
    if (!displayName && identity.displayName) displayName = identity.displayName;
  }

  const resend = resendConfig();
  if (resend) {
    await sendViaResend(resend, {
      to: opts.to,
      subject: opts.subject,
      html: opts.html,
      displayName,
      replyTo,
      attachments: opts.attachments,
    });
    return;
  }

  const message: any = {
    subject: opts.subject,
    body: {
      contentType: "HTML",
      content: opts.html,
    },
    toRecipients: [
      {
        emailAddress: {
          address: opts.to,
        },
      },
    ],
  };
  if (replyTo) {
    message.replyTo = [{ emailAddress: { address: replyTo, ...(displayName ? { name: displayName } : {}) } }];
  }
  if (displayName) {
    // Graph will only honor the display name on the From field; the
    // address itself is locked to the connected mailbox unless
    // "Send As" is granted, which we do not assume.
    message.from = { emailAddress: { name: displayName } };
  }
  if (opts.attachments && opts.attachments.length > 0) {
    message.attachments = opts.attachments.map((a) => ({
      "@odata.type": "#microsoft.graph.fileAttachment",
      name: a.name,
      contentBytes: a.contentBytes,
      contentType: a.contentType,
    }));
  }
  await outlookGraphFetch("/v1.0/me/sendMail", {
    method: "POST",
    body: {
      message,
      saveToSentItems: true,
    },
  });
}

/**
 * Look up the most recent inbox message received from `fromAddress` after
 * `since`. Used by the marketing reply-poll sweep to detect prospect
 * replies to sent cold emails. Returns the received time, or null when no
 * such message exists.
 */
export async function findLatestReplyFromSender(opts: {
  fromAddress: string;
  since: Date;
}): Promise<Date | null> {
  // OData string literals escape single quotes by doubling them.
  const address = opts.fromAddress.replace(/'/g, "''");
  const filter =
    `receivedDateTime ge ${opts.since.toISOString()} ` +
    `and from/emailAddress/address eq '${address}'`;
  const params = new URLSearchParams({
    $filter: filter,
    $orderby: "receivedDateTime desc",
    $select: "receivedDateTime",
    $top: "1",
  });
  const response = await outlookGraphFetch(
    `/v1.0/me/mailFolders/inbox/messages?${params.toString()}`,
  );
  const res = (await response.json()) as { value?: { receivedDateTime?: string }[] };
  const received = res.value?.[0]?.receivedDateTime;
  if (!received) return null;
  const date = new Date(received);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function isOutlookConfigured(): Promise<boolean> {
  if (resendConfig()) return true;
  try {
    // A cheap real request is the only reliable signal: connection listings
    // can claim "added" while the credential proxy has nothing to serve.
    await outlookGraphFetch("/v1.0/me?$select=id");
    return true;
  } catch {
    return false;
  }
}
