export interface MailEnv {
  LOCAL_TEST_MAIL_TOKEN?: string;
  GMAIL_CLIENT_ID?: string;
  GMAIL_CLIENT_SECRET?: string;
  GMAIL_REFRESH_TOKEN?: string;
  GMAIL_FROM?: string;
}

type Mailer =
  | { kind: "local-test"; endpoint: string; token: string }
  | {
      kind: "gmail";
      clientId: string;
      clientSecret: string;
      refreshToken: string;
      from: string;
    };

interface CodeMail {
  to: string;
  subject: string;
  text: string;
  challengeId: string;
}

const addressPattern = /^[^\s<>@,;\x00-\x1f\x7f]+@[a-z0-9.-]+\.[a-z]+$/i;
const encoder = new TextEncoder();

export function codeMailer(env: MailEnv, bridge: string | null): Mailer | null {
  if (bridge) {
    return env.LOCAL_TEST_MAIL_TOKEN
      ? {
          kind: "local-test",
          endpoint: bridge + "/mail",
          token: env.LOCAL_TEST_MAIL_TOKEN,
        }
      : null;
  }
  if (
    env.GMAIL_CLIENT_ID &&
    env.GMAIL_CLIENT_SECRET &&
    env.GMAIL_REFRESH_TOKEN &&
    env.GMAIL_FROM &&
    addressPattern.test(env.GMAIL_FROM)
  ) {
    return {
      kind: "gmail",
      clientId: env.GMAIL_CLIENT_ID,
      clientSecret: env.GMAIL_CLIENT_SECRET,
      refreshToken: env.GMAIL_REFRESH_TOKEN,
      from: env.GMAIL_FROM,
    };
  }
  return null;
}

function base64(value: string) {
  return btoa(
    Array.from(encoder.encode(value), (byte) => String.fromCharCode(byte)).join(
      "",
    ),
  );
}

function gmailMessage(from: string, mail: CodeMail) {
  if (!addressPattern.test(mail.to)) throw new Error("Invalid Gmail recipient");

  // Fold RFC 2047 encoded words without splitting UTF-8 characters.
  const subject = (mail.subject.match(/.{1,12}/gu) ?? [])
    .map((part) => `=?UTF-8?B?${base64(part)}?=`)
    .join("\r\n ");
  const lines = base64(mail.text).match(/.{1,76}/g) ?? [];
  return base64(
    [
      `From: ${from}`,
      `To: ${mail.to}`,
      `Subject: ${subject}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      ...lines,
      "",
    ].join("\r\n"),
  )
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export async function sendCodeMail(mailer: Mailer, mail: CodeMail) {
  const options = {
    method: "POST",
    redirect: "manual" as const,
    signal: AbortSignal.timeout(10_000),
  };
  let delivery: Response;
  if (mailer.kind === "gmail") {
    const raw = gmailMessage(mailer.from, mail);
    const token = await fetch("https://oauth2.googleapis.com/token", {
      ...options,
      body: new URLSearchParams({
        client_id: mailer.clientId,
        client_secret: mailer.clientSecret,
        refresh_token: mailer.refreshToken,
        grant_type: "refresh_token",
      }),
    });
    if (!token.ok)
      throw new Error(`Gmail authorization failed (${token.status})`);
    const { access_token } = (await token.json()) as { access_token?: unknown };
    if (typeof access_token !== "string" || !access_token) {
      throw new Error("Gmail did not return an access token");
    }
    delivery = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(mailer.from)}/messages/send`,
      {
        ...options,
        headers: {
          Authorization: `Bearer ${access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ raw }),
      },
    );
  } else {
    delivery = await fetch(mailer.endpoint, {
      ...options,
      headers: {
        Authorization: `Bearer ${mailer.token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": `login/${mail.challengeId}`,
      },
      body: JSON.stringify({
        to: [mail.to],
        subject: mail.subject,
        text: mail.text,
      }),
    });
  }
  if (!delivery.ok)
    throw new Error(`Mail provider rejected delivery (${delivery.status})`);
  const { id } = (await delivery.json()) as { id?: unknown };
  if (typeof id !== "string" || !id)
    throw new Error("Mail provider returned no message ID");
}
