import assert from "node:assert/strict";
import test from "node:test";
import { codeMailer, sendCodeMail } from "../worker/mail.ts";

const gmailEnv = {
  GMAIL_CLIENT_ID: "client-id",
  GMAIL_CLIENT_SECRET: "client-secret",
  GMAIL_REFRESH_TOKEN: "refresh-token",
  GMAIL_FROM: "sender@example.com",
};
const mail = {
  to: "editor@example.org",
  subject: "Код отзыва всех сессий в ya-admin-you-know",
  text: "Код отзыва всех сессий: 123456\nСайт: https://test.example.org/\nКод действует 10 минут.",
  challengeId: "challenge",
};

test("Gmail sends a UTF-8 message from the configured account", async ({
  mock,
}) => {
  const calls = [];
  mock.method(globalThis, "fetch", async (...args) => {
    calls.push(args);
    return Response.json(
      calls.length === 1 ? { access_token: "access" } : { id: "message" },
    );
  });
  await sendCodeMail(codeMailer(gmailEnv, null), mail);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], "https://oauth2.googleapis.com/token");
  assert.equal(calls[0][1].body.get("grant_type"), "refresh_token");
  assert.equal(calls[0][1].body.get("refresh_token"), "refresh-token");
  assert.equal(
    calls[1][0],
    "https://gmail.googleapis.com/gmail/v1/users/sender%40example.com/messages/send",
  );
  assert.equal(calls[1][1].headers.Authorization, "Bearer access");
  assert.equal(calls[0][1].redirect, "manual");
  assert.equal(calls[1][1].redirect, "manual");
  assert.equal(calls[0][1].signal, calls[1][1].signal);
  const { raw } = JSON.parse(calls[1][1].body);
  assert.match(raw, /^[a-zA-Z0-9_-]+$/);
  const [headers, body] = Buffer.from(raw, "base64url")
    .toString("utf8")
    .split("\r\n\r\n");
  assert.match(
    headers,
    /^From: sender@example\.com\r\nTo: editor@example\.org\r\n/,
  );
  const subject = [...headers.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)]
    .map(([, part]) => Buffer.from(part, "base64").toString("utf8"))
    .join("");
  assert.equal(subject, mail.subject);
  assert.equal(Buffer.from(body, "base64").toString("utf8"), mail.text);
});

test("invalid recipients and failed authorization prevent sending", async ({
  mock,
}) => {
  const fetch = mock.method(globalThis, "fetch", async () =>
    Response.json({}, { status: 401 }),
  );
  const mailer = codeMailer(gmailEnv, null);
  await assert.rejects(
    sendCodeMail(mailer, {
      ...mail,
      to: "somebody@example.org\r\nBcc: other@example.com",
    }),
    /Invalid Gmail recipient/,
  );
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(
    sendCodeMail(mailer, mail),
    /Gmail authorization failed \(401\)/,
  );
  assert.equal(fetch.mock.callCount(), 1);
});

test("the existing local smoke tests use their local mailbox", async ({
  mock,
}) => {
  assert.equal(codeMailer({ GMAIL_FROM: gmailEnv.GMAIL_FROM }, null), null);
  assert.equal(codeMailer(gmailEnv, "http://127.0.0.1:8790"), null);
  const fetch = mock.method(globalThis, "fetch", async () =>
    Response.json({ id: "fixture" }),
  );
  const mailer = codeMailer(
    { ...gmailEnv, LOCAL_TEST_MAIL_TOKEN: "test-token" },
    "http://127.0.0.1:8790",
  );
  await sendCodeMail(mailer, mail);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "http://127.0.0.1:8790/mail");
  assert.equal(options.headers.Authorization, "Bearer test-token");
  assert.equal(options.headers["Idempotency-Key"], "login/challenge");
  assert.deepEqual(JSON.parse(options.body).to, [mail.to]);
});
