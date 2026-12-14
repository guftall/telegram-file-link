import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";

const [rawUrl, rawAdmin] = process.argv.slice(2);
if (!rawUrl) {
  console.error("Usage: npm run connect -- <worker-url> <admin-username>");
  console.error("The bot token is read from stdin.");
  process.exit(1);
}

const url = new URL("/telegram", rawUrl);
if (url.protocol !== "https:") throw new Error("Expected an HTTPS Worker URL");

const admin = String(rawAdmin || process.env.ADMIN_USERNAME || "")
  .replace(/^@/, "")
  .trim();
if (!/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(admin)) {
  throw new Error("Pass the admin's Telegram username (without @) as the second argument");
}

const token = readFileSync(0, "utf8").trim();
if (!/^\d+:[\w-]+$/.test(token)) throw new Error("Invalid bot token on stdin");

const secret = randomBytes(32).toString("hex");

async function api(method, data = {}) {
  const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  }).catch(() => {
    throw new Error("Cannot reach Telegram");
  });
  if (!response.ok) throw new Error(method + " failed with HTTP " + response.status);
  const result = await response.json();
  if (!result.ok) throw new Error(method + ": " + result.description);
  return result.result;
}

const bot = await api("getMe");
console.log("Connecting @" + bot.username);

const upload = spawnSync("node_modules/.bin/wrangler", ["secret", "bulk"], {
  input: JSON.stringify({
    BOT_TOKEN: token,
    WEBHOOK_SECRET: secret,
    ADMIN_USERNAME: admin,
  }),
  stdio: ["pipe", "inherit", "inherit"],
});
if (upload.error) throw upload.error;
if (upload.status !== 0) throw new Error("Secret upload failed");

await api("setWebhook", {
  url: url.href,
  secret_token: secret,
  allowed_updates: ["message"],
  drop_pending_updates: true,
});

await api("setMyCommands", {
  commands: [
    { command: "start", description: "Show help" },
    { command: "setup", description: "Configure the bot" },
    { command: "s3", description: "Change S3 storage" },
    { command: "telegram", description: "Change Telegram app credentials" },
    { command: "status", description: "Queue and configuration status" },
    { command: "test", description: "Test the S3 connection" },
    { command: "public", description: "Open or restrict uploads" },
    { command: "admin", description: "Manage admins" },
    { command: "cancel", description: "Stop the current wizard" },
  ],
});

console.log("Registered " + url.href);
console.log("Open https://t.me/" + bot.username + " and send /start, then /setup.");
