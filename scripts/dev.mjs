import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const children = new Set();
let stopping = false;

function start(script, args, overrides = {}) {
  const executable = fileURLToPath(
    new URL(`../node_modules/${script}`, import.meta.url),
  );
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [executable, ...args], {
      cwd: root,
      env: { ...process.env, ...overrides },
      stdio: "inherit",
    });
    children.add(child);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      children.delete(child);
      if (code === 0 || stopping) resolve();
      else reject(new Error(`${script} stopped (${signal ?? code})`));
    });
  });
}

function stop(signal) {
  stopping = true;
  for (const child of children) child.kill(signal);
}

process.once("SIGINT", () => stop("SIGINT"));
process.once("SIGTERM", () => stop("SIGTERM"));

const wrangler = "wrangler/bin/wrangler.js";
try {
  await start(wrangler, ["d1", "migrations", "apply", "DB", "--local"]);
  if (!stopping) {
    const api = start(wrangler, ["dev", "--local"]);
    const ui = start("vite/bin/vite.js", [], {
      VITE_API_URL: "http://127.0.0.1:8787",
    });
    try {
      await Promise.race([api, ui]);
    } finally {
      stop("SIGTERM");
      await Promise.allSettled([api, ui]);
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
