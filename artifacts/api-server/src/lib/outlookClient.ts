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

// ---- Resend (off Replit) ----
// When RESEND_API_KEY is set, all app email goes out through Resend from
// EMAIL_FROM_ADDRESS (an address on a domain verified in Resend, e.g.
// notifications@rcccrm.com) under each company's own display name, with
// replies going to the company's email from Settings.
function resendConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM_ADDRESS);
}

function plainName(name: string): string {
  return name.replace(/[<>"\r\n]/g, "").trim();
}

async function sendViaResend(opts: {
  to: string;
  subject: string;
  html: string;
  attachments?: { name: string; contentBytes: string; contentType: string }[];
  replyTo: string | null;
  displayName: string | null;
}): Promise<void> {
  const fromAddress = process.env.EMAIL_FROM_ADDRESS!;
  const from = opts.displayName ? `${plainName(opts.displayName)} <${fromAddress}>` : fromAddress;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [opts.to],
      subject: opts.subject,
      html: opts.html,
      ...(opts.replyTo ? { reply_to: opts.replyTo } : {}),
      ...(opts.attachments?.length
        ? { attachments: opts.attachments.map((a) => ({ filename: a.name, content: a.contentBytes })) }
        : {}),
    }),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new Error(`Email send failed (${res.status}): ${detail}`);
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

  if (resendConfigured()) {
    await sendViaResend({ ...opts, replyTo, displayName });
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
  // Reading an inbox needs the Outlook connection; Resend only sends.
  if (resendConfigured()) return null;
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
  if (resendConfigured()) return true;
  try {
    // A cheap real request is the only reliable signal: connection listings
    // can claim "added" while the credential proxy has nothing to serve.
    await outlookGraphFetch("/v1.0/me?$select=id");
    return true;
  } catch {
    return false;
  }
}
