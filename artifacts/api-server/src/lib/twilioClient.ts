interface TwilioConnectionSettings {
  settings: {
    account_sid: string;
    auth_token: string;
    phone_number: string;
  };
}

async function getTwilioCredentials() {
  // Off Replit: your own Twilio account, set on the server.
  if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
    return {
      accountSid: process.env.TWILIO_ACCOUNT_SID,
      authToken: process.env.TWILIO_AUTH_TOKEN,
      fromPhone: process.env.TWILIO_FROM_NUMBER ?? "",
    };
  }
  const hostname = process.env.REPLIT_CONNECTORS_HOSTNAME;
  const xReplitToken = process.env.REPL_IDENTITY
    ? "repl " + process.env.REPL_IDENTITY
    : process.env.WEB_REPL_RENEWAL
      ? "depl " + process.env.WEB_REPL_RENEWAL
      : null;

  if (!xReplitToken) {
    throw new Error("X-Replit-Token not found for repl/depl");
  }

  const url = new URL(`https://${hostname}/api/v2/connection`);
  url.searchParams.set("include_secrets", "true");
  url.searchParams.set("connector_names", "twilio");

  const response = await fetch(url.toString(), {
    headers: {
      Accept: "application/json",
      "X-Replit-Token": xReplitToken,
    },
  });

  const data = await response.json() as { items?: TwilioConnectionSettings[] };
  const conn = data.items?.[0] ?? null;

  if (!conn?.settings?.account_sid || !conn?.settings?.auth_token) {
    throw new Error("Twilio connection not found or not authorized. Please connect your Twilio account in Replit integrations.");
  }

  return {
    accountSid: conn.settings.account_sid,
    authToken: conn.settings.auth_token,
    fromPhone: conn.settings.phone_number,
  };
}

export async function sendSms(to: string, body: string): Promise<void> {
  const { accountSid, authToken, fromPhone } = await getTwilioCredentials();

  if (!fromPhone) {
    throw new Error("Twilio phone number not configured in the connection settings.");
  }

  const url = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`;
  const params = new URLSearchParams({
    To: to,
    From: fromPhone,
    Body: body,
  });

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: "Basic " + Buffer.from(`${accountSid}:${authToken}`).toString("base64"),
    },
    body: params.toString(),
  });

  if (!response.ok) {
    const err = await response.json().catch(() => ({})) as { message?: string };
    throw new Error(`Twilio SMS failed: ${err.message || response.statusText}`);
  }
}

export async function isTwilioConfigured(): Promise<boolean> {
  try {
    await getTwilioCredentials();
    return true;
  } catch {
    return false;
  }
}
