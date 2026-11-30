import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const varsFile = join(root, ".dev.vars");
const secretNames = [
  "GMAIL_CLIENT_ID",
  "GMAIL_CLIENT_SECRET",
  "GMAIL_REFRESH_TOKEN",
  "GMAIL_FROM",
];
const tokenEndpoint = "https://oauth2.googleapis.com/token";

function readLocalVars() {
  return existsSync(varsFile) ? readFileSync(varsFile, "utf8") : "";
}

function saveLocal(secrets) {
  const previous = readLocalVars();
  const removed = new RegExp(
    `^[ \\t]*(?:export[ \\t]+)?(?:${secretNames.join("|")})[ \\t]*=[^\\r\\n]*(?:\\r?\\n|$)`,
    "gm",
  );
  const preserved = previous.replace(removed, "");
  const existing = parseEnv(preserved);
  const values = { ...secrets };
  if (!existing.AUTH_SECRET)
    values.AUTH_SECRET = randomBytes(32).toString("hex");
  const lines = Object.entries(values).map(
    ([name, value]) => `${name}=${JSON.stringify(value)}`,
  );
  const directory = mkdtempSync(join(root, ".dev.vars."));
  try {
    const temporary = join(directory, "credentials");
    const prefix =
      preserved && !preserved.endsWith("\n") ? preserved + "\n" : preserved;
    writeFileSync(temporary, prefix + lines.join("\n") + "\n", { mode: 0o600 });
    renameSync(temporary, varsFile);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  console.log(
    "Gmail настроен в локальном .dev.vars. Если dev уже запущен, перезапустите его.",
  );
}

function uploadCloud() {
  const local = parseEnv(readLocalVars());
  if (!secretNames.every((name) => local[name])) {
    throw new Error("Сначала настройте Gmail для локального запуска.");
  }
  const secrets = Object.fromEntries(
    secretNames.map((name) => [name, local[name]]),
  );
  const wrangler = join(root, "node_modules/wrangler/bin/wrangler.js");
  const result = spawnSync(process.execPath, [wrangler, "secret", "bulk"], {
    cwd: root,
    input: JSON.stringify(secrets),
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 45_000,
  });
  if (result.status !== 0)
    throw new Error(
      "Wrangler не сохранил секреты Gmail. Проверьте доступ к Worker.",
    );
  console.log(
    "Секреты Gmail сохранены в Cloudflare. Для обновления кода запустите npm run deploy:api.",
  );
}

async function getAuthorizationCode(clientId, sender, verifier) {
  const state = randomBytes(24).toString("base64url");
  const server = createServer();
  const signal = AbortSignal.timeout(5 * 60_000);
  let redirectUri;
  try {
    const code = await new Promise((resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => reject(new Error("Истекло время входа в Google.")),
        { once: true },
      );
      server.on("error", reject);
      server.on("request", (request, response) => {
        const url = new URL(request.url, redirectUri);
        const match =
          url.pathname === "/" && url.searchParams.get("state") === state;
        const code = match && url.searchParams.get("code");
        response.writeHead(code ? 200 : 400, {
          "Content-Type": "text/plain; charset=UTF-8",
          "Cache-Control": "no-store",
          Connection: "close",
        });
        response.end(
          code
            ? "Доступ подтверждён. Можно вернуться к терминалу."
            : "Google не подтвердил доступ.",
        );
        if (code) resolve(code);
        else if (match)
          reject(new Error("Google не подтвердил доступ на отправку писем."));
      });
      server.listen(0, "127.0.0.1", () => {
        redirectUri = `http://127.0.0.1:${server.address().port}/`;
        const params = new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: "code",
          scope: "https://www.googleapis.com/auth/gmail.send",
          access_type: "offline",
          prompt: "consent",
          login_hint: sender,
          state,
          code_challenge: createHash("sha256")
            .update(verifier)
            .digest("base64url"),
          code_challenge_method: "S256",
        });
        console.log("Откройте ссылку и подтвердите отправку писем в Google:");
        console.log(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
      });
    });
    return { code, redirectUri };
  } finally {
    server.close();
  }
}

async function setup(file, sender) {
  let client;
  try {
    client = JSON.parse(readFileSync(file, "utf8")).installed;
  } catch {
    throw new Error("Укажите скачанный JSON-файл OAuth-клиента Google.");
  }
  if (
    typeof client?.client_id !== "string" ||
    typeof client.client_secret !== "string"
  ) {
    throw new Error("Нужен OAuth-клиент Google с типом Desktop app.");
  }
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]+$/i.test(sender)) {
    throw new Error("Укажите адрес ящика, с которого будут приходить коды.");
  }
  const verifier = randomBytes(48).toString("base64url");
  const { code, redirectUri } = await getAuthorizationCode(
    client.client_id,
    sender,
    verifier,
  );
  const response = await fetch(tokenEndpoint, {
    method: "POST",
    body: new URLSearchParams({
      client_id: client.client_id,
      client_secret: client.client_secret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
    }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok)
    throw new Error(`Google отклонил авторизацию (HTTP ${response.status}).`);
  const token = await response.json();
  if (typeof token.refresh_token !== "string" || !token.refresh_token) {
    throw new Error("Google не выдал токен для работы без повторного входа.");
  }
  saveLocal({
    GMAIL_CLIENT_ID: client.client_id,
    GMAIL_CLIENT_SECRET: client.client_secret,
    GMAIL_REFRESH_TOKEN: token.refresh_token,
    GMAIL_FROM: sender,
  });
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--cloud") uploadCloud();
  else if (args.length === 2) await setup(...args);
  else
    throw new Error(
      "Использование: node scripts/authorize-gmail.mjs <oauth-client.json> <email> или --cloud",
    );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
