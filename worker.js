import { AwsClient } from "aws4fetch";
import {
  TelegramClient,
  MemoryStorage,
  WebCryptoProvider,
  WebPlatform,
  WebSocketTransport,
} from "@mtcute/web";
import { WebSocketConnection } from "@fuman/net";
import wasm from "./node_modules/@mtcute/wasm/mtcute.wasm";
import {
  DEFAULT_PREFIX,
  buildS3Target,
  mask,
  documentId,
  parseApiId,
  parseApiHash,
  parseEndpoint,
  parseRegion,
  parseBucket,
  parseCredential,
  parsePrefix,
} from "./lib.js";

const QUEUE = "main";
const limit = 20 * 1024 * 1024;
const tooLarge = "Telegram bots can download files up to 20 MB. Send a smaller file.";

function queue(env) {
  return env.TRANSFERS.getByName(QUEUE);
}

// Stored configuration wins; environment variables remain supported so an
// existing deployment can keep working without re-running setup.
function mergeConfig(env, stored = {}) {
  return {
    s3:
      stored.s3 ??
      (env.S3_BUCKET_URL
        ? {
            legacyUrl: env.S3_BUCKET_URL,
            region: env.S3_REGION,
            accessKeyId: env.S3_ACCESS_KEY_ID,
            secretAccessKey: env.S3_SECRET_ACCESS_KEY,
          }
        : null),
    telegram:
      stored.telegram ??
      (env.API_ID ? { apiId: String(env.API_ID), apiHash: env.API_HASH } : null),
    publicUploads: stored.publicUploads !== false,
    admins: stored.admins ?? [],
    wizards: stored.wizards ?? {},
  };
}

async function loadConfig(env) {
  const response = await queue(env).fetch("https://queue/config");
  if (!response.ok) throw new Error("Configuration unavailable");
  return response.json();
}

async function saveConfig(env, patch) {
  const response = await queue(env).fetch("https://queue/config", {
    method: "POST",
    body: JSON.stringify(patch),
  });
  if (!response.ok) throw new Error("Could not save configuration");
  return response.json();
}

function s3Fetch(s3, key, method, options = {}) {
  const target = buildS3Target(s3);
  const client = new AwsClient({
    service: "s3",
    region: target.region,
    accessKeyId: target.accessKeyId,
    secretAccessKey: target.secretAccessKey,
    retries: 2,
  });
  return client.fetch(target.base + "/" + key, {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(90000),
    ...options,
  });
}

async function telegram(token, method, data) {
  const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const result = await response.json().catch(() => ({ ok: false, description: "Invalid response" }));
  if (!result.ok) throw new Error(result.description || "Telegram request failed", { cause: response.status });
  return result.result;
}

function say(env, chatId, text, messageId) {
  return telegram(env.BOT_TOKEN, "sendMessage", {
    chat_id: chatId,
    text,
    link_preview_options: { is_disabled: true },
    ...(messageId && {
      reply_parameters: { message_id: messageId, allow_sending_without_reply: true },
    }),
  }).catch(() => {});
}

async function remove(env, chatId, messageId) {
  try {
    await telegram(env.BOT_TOKEN, "deleteMessage", { chat_id: chatId, message_id: messageId });
    return true;
  } catch {
    return false;
  }
}

function pickFile(message) {
  return (
    message.document ??
    message.photo?.at(-1) ??
    message.video ??
    message.audio ??
    message.voice ??
    message.video_note ??
    message.animation ??
    message.sticker
  );
}

function isAdmin(env, config, from) {
  if (!from?.id) return false;
  if (config.admins.includes(from.id)) return true;
  if (config.admins.length) return false;
  const expected = String(env.ADMIN_USERNAME || "").replace(/^@/, "").toLowerCase();
  const actual = String(from.username || "").toLowerCase();
  return Boolean(expected && actual && expected === actual);
}

function omit(object, key) {
  const copy = { ...object };
  delete copy[key];
  return copy;
}

// ---------------------------------------------------------------- setup wizard

const sequences = {
  full: [
    "api_id",
    "api_hash",
    "s3_endpoint",
    "s3_region",
    "s3_bucket",
    "s3_access",
    "s3_secret",
    "s3_prefix",
    "test",
  ],
  s3: ["s3_endpoint", "s3_region", "s3_bucket", "s3_access", "s3_secret", "s3_prefix", "test"],
  telegram: ["api_id", "api_hash"],
};

const fieldFor = {
  api_id: "apiId",
  api_hash: "apiHash",
  s3_endpoint: "endpoint",
  s3_region: "region",
  s3_bucket: "bucket",
  s3_access: "accessKeyId",
  s3_secret: "secretAccessKey",
  s3_prefix: "prefix",
};

const prompts = {
  api_id:
    "Create an app at https://my.telegram.org/apps and send its API ID (numbers only).",
  api_hash: "Send the 32-character API hash from the same page.",
  s3_endpoint:
    "Send the HTTPS endpoint, for example https://s3.us-east-1.amazonaws.com or your provider's regional endpoint.",
  s3_region: "Send the signing region, for example us-east-1 or ir-thr-at1.",
  s3_bucket: "Send the bucket name. Files are stored under the bot's prefix inside it.",
  s3_access: "Send the access key ID.",
  s3_secret: "Send the secret access key. Your message will be deleted right after it is read.",
  s3_prefix: 'Send the folder name inside the bucket, or send skip to use "telegram".',
};

function promptText(step, index, total) {
  return "Step " + (index + 1) + "/" + total + " · " + prompts[step] + "\n\n/cancel stops setup.";
}

function summary(config) {
  const s3 = config.s3;
  const lines = ["Configuration saved.", ""];
  if (s3?.legacyUrl) {
    lines.push("S3: configured from environment");
  } else if (s3) {
    lines.push("S3: " + s3.bucket + " @ " + s3.endpoint);
    lines.push("Prefix: " + (s3.prefix || DEFAULT_PREFIX));
  } else {
    lines.push("S3: not configured");
  }
  lines.push("Access key: " + (s3 ? mask(s3.accessKeyId) : "not set"));
  lines.push("Telegram app: API_ID " + (config.telegram?.apiId ?? "not set"));
  lines.push("Public uploads: " + (config.publicUploads ? "on" : "off"));
  lines.push("", "Forward a file to the bot to test it.");
  return lines.join("\n");
}

async function promptStep(env, chatId, mode, index) {
  const steps = sequences[mode];
  if (steps[index] === "test") return;
  return say(env, chatId, promptText(steps[index], index, steps.length));
}

async function startWizard(env, config, message, mode) {
  const chatId = message.chat.id;
  const wizards = { ...config.wizards, [chatId]: { mode, index: 0, draft: {} } };
  await saveConfig(env, { wizards });
  return promptStep(env, chatId, mode, 0);
}

async function describeFailure(response, action) {
  const body = await response.text().catch(() => "");
  const code = body.match(/<Code>([^<]+)<\/Code>/)?.[1];
  return action + " failed with HTTP " + response.status + (code ? " (" + code + ")" : "");
}

async function testS3(s3) {
  const key = "setup-test-" + crypto.randomUUID();
  try {
    const put = await s3Fetch(s3, key, "PUT", {
      body: "ok",
      headers: { "Content-Type": "text/plain" },
    });
    if (!put.ok) throw new Error(await describeFailure(put, "PUT"));
    const head = await s3Fetch(s3, key, "HEAD");
    if (!head.ok) throw new Error(await describeFailure(head, "HEAD"));
    return null;
  } catch (error) {
    return error.message;
  } finally {
    await s3Fetch(s3, key, "DELETE").catch(() => {});
  }
}

async function finishStorage(env, config, chatId, wizard) {
  const draft = wizard.draft;
  const s3 = {
    endpoint: draft.endpoint,
    region: draft.region,
    bucket: draft.bucket,
    accessKeyId: draft.accessKeyId,
    secretAccessKey: draft.secretAccessKey,
    prefix: draft.prefix || DEFAULT_PREFIX,
  };
  const failure = await testS3(s3);
  if (failure) {
    await say(
      env,
      chatId,
      "Storage test failed: " +
        failure +
        "\n\nSend anything to retry, /s3 to re-enter the settings, or /cancel.",
    );
    return;
  }
  const patch = { s3, wizards: omit(config.wizards, chatId) };
  if (wizard.mode !== "s3") {
    patch.telegram = { apiId: draft.apiId, apiHash: draft.apiHash };
  }
  const updated = await saveConfig(env, patch);
  await say(env, chatId, summary(updated));
}

async function wizardInput(env, config, message) {
  const chatId = message.chat.id;
  const wizard = config.wizards[chatId];
  const steps = sequences[wizard.mode];
  const step = steps[wizard.index];

  if (step === "test") return finishStorage(env, config, chatId, wizard);

  const text = String(message.text || "").trim();
  const result =
    step === "api_id"
      ? parseApiId(text)
      : step === "api_hash"
        ? parseApiHash(text)
        : step === "s3_endpoint"
          ? parseEndpoint(text)
          : step === "s3_region"
            ? parseRegion(text)
            : step === "s3_bucket"
              ? parseBucket(text)
              : step === "s3_access"
                ? parseCredential(text, "Access key ID")
                : step === "s3_secret"
                  ? parseCredential(text, "Secret access key")
                  : step === "s3_prefix"
                    ? text.toLowerCase() === "skip"
                      ? { value: DEFAULT_PREFIX }
                      : parsePrefix(text)
                    : { error: "Unexpected setup step." };

  if (result.error) {
    return say(env, chatId, result.error + "\n\nSend the value again, or /cancel to stop.");
  }

  const draft = { ...wizard.draft, [fieldFor[step]]: result.value };
  if (step === "s3_secret") await remove(env, chatId, message.message_id);

  const index = wizard.index + 1;
  if (index >= steps.length) {
    const updated = await saveConfig(env, {
      telegram: { apiId: draft.apiId, apiHash: draft.apiHash },
      wizards: omit(config.wizards, chatId),
    });
    return say(env, chatId, summary(updated));
  }

  const wizards = { ...config.wizards, [chatId]: { ...wizard, index, draft } };
  const updated = await saveConfig(env, { wizards });
  if (steps[index] === "test") return finishStorage(env, updated, chatId, wizards[chatId]);
  return promptStep(env, chatId, wizard.mode, index);
}

// -------------------------------------------------------------------- commands

const help = [
  "Send or forward a file and I'll reply with a public download link.",
  "",
  "Admin commands:",
  "/setup — configure the bot",
  "/s3 — change S3 storage",
  "/telegram — change Telegram app credentials",
  "/status — queue and configuration status",
  "/test — test the S3 connection",
  "/public on|off — open or restrict uploads",
  "/admin add|remove|list — manage admins",
  "/cancel — stop the current wizard",
].join("\n");

async function status(env, config, message) {
  const chatId = message.chat.id;
  let data = null;
  try {
    const response = await queue(env).fetch("https://queue/status");
    if (response.ok) data = await response.json();
  } catch {}
  const s3 = config.s3;
  const lines = [
    "Status",
    "",
    s3
      ? "S3: " + (s3.legacyUrl ? "configured from environment" : s3.bucket + " @ " + s3.endpoint)
      : "S3: not configured",
    s3 ? "Access key: " + mask(s3.accessKeyId) : null,
    s3 && !s3.legacyUrl ? "Prefix: " + (s3.prefix || DEFAULT_PREFIX) : null,
    "Telegram app: " + (config.telegram ? "API_ID " + config.telegram.apiId : "not configured"),
    "Public uploads: " + (config.publicUploads ? "on" : "off"),
    "Admins: " + (config.admins.length ? config.admins.join(", ") : "none claimed"),
  ].filter(Boolean);
  if (data) {
    lines.push("MTProto session: " + (data.session ? "saved" : "not created yet"));
    const jobs = data.report || [];
    lines.push("Queue: " + jobs.length + " job(s)");
    for (const job of jobs.slice(0, 5)) {
      const percent =
        job.bytes === undefined || !job.size ? null : Math.floor((100 * job.bytes) / job.size);
      lines.push(
        "• " +
          (job.stage || "queued") +
          (percent === null ? "" : " · " + percent + "%") +
          (job.error ? " · " + job.error : ""),
      );
    }
  } else {
    lines.push("Queue: unavailable");
  }
  return say(env, chatId, lines.join("\n"));
}

async function testCommand(env, config, message) {
  const chatId = message.chat.id;
  if (!config.s3) return say(env, chatId, "S3 is not configured. Run /setup.");
  const failure = await testS3(config.s3);
  return say(env, chatId, failure ? "Storage test failed: " + failure : "Storage test passed.");
}

async function publicCommand(env, config, message, value) {
  const chatId = message.chat.id;
  const option = String(value || "").toLowerCase();
  if (!["on", "off"].includes(option)) return say(env, chatId, "Use /public on or /public off.");
  const updated = await saveConfig(env, { publicUploads: option === "on" });
  return say(
    env,
    chatId,
    "Public uploads are " +
      (updated.publicUploads ? "on. Anyone can send files." : "off. Only admins can send files."),
  );
}

async function adminCommand(env, config, message, args) {
  const chatId = message.chat.id;
  const [action, raw] = args;
  if (!action || action === "list") {
    return say(
      env,
      chatId,
      config.admins.length
        ? "Admins:\n" + config.admins.map((id) => "• " + id).join("\n")
        : "No admins claimed yet. The ADMIN_USERNAME account becomes admin on first contact.",
    );
  }
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return say(env, chatId, "Send a numeric Telegram user ID. You can get one from @userinfobot.");
  }
  if (action === "add") {
    if (config.admins.includes(id)) return say(env, chatId, "That user is already an admin.");
    const updated = await saveConfig(env, { admins: [...config.admins, id] });
    return say(env, chatId, "Admin added. Admins: " + updated.admins.join(", "));
  }
  if (action === "remove") {
    if (!config.admins.includes(id)) return say(env, chatId, "That user is not an admin.");
    if (config.admins.length === 1) return say(env, chatId, "The last admin cannot be removed.");
    const updated = await saveConfig(env, {
      admins: config.admins.filter((item) => item !== id),
    });
    return say(env, chatId, "Admin removed. Admins: " + (updated.admins.join(", ") || "none"));
  }
  return say(env, chatId, "Use /admin add <id>, /admin remove <id> or /admin list.");
}

async function handleCommand(env, config, admin, message, text) {
  const chatId = message.chat.id;
  const [raw, ...args] = text.slice(1).trim().split(/\s+/);
  const command = (raw || "").split("@")[0].toLowerCase();

  if (command === "start" || command === "help") {
    if (!admin) {
      return say(
        env,
        chatId,
        "Send or forward a file and I'll reply with a public download link.",
        message.message_id,
      );
    }
    const intro = config.s3 ? help : "Bot is not configured yet. Run /setup.\n\n" + help;
    return say(env, chatId, intro, message.message_id);
  }
  if (!admin) return say(env, chatId, "That command is for the bot admin.", message.message_id);

  switch (command) {
    case "setup":
      return startWizard(env, config, message, "full");
    case "s3":
      return startWizard(env, config, message, "s3");
    case "telegram":
      return startWizard(env, config, message, "telegram");
    case "cancel": {
      if (!config.wizards[chatId]) return say(env, chatId, "Nothing to cancel.");
      await saveConfig(env, { wizards: omit(config.wizards, chatId) });
      return say(env, chatId, "Setup cancelled.");
    }
    case "status":
      return status(env, config, message);
    case "test":
      return testCommand(env, config, message);
    case "public":
      return publicCommand(env, config, message, args[0]);
    case "admin":
      return adminCommand(env, config, message, args);
    default:
      return say(env, chatId, "Unknown command. Send /help for the list.", message.message_id);
  }
}

// ---------------------------------------------------------------------- upload

async function upload(env, config, message, file, origin) {
  const s3 = config.s3;
  if (!s3) return "File storage is not configured. Ask the bot admin to run /setup.";

  if (file.file_size > limit) {
    if (!config.telegram) {
      return "Large files need Telegram API credentials. Ask the bot admin to run /telegram.";
    }
    const result = await queue(env).fetch("https://queue/add", {
      method: "POST",
      body: JSON.stringify({
        chat: message.chat.id,
        message: message.message_id,
        file,
        origin,
      }),
    });
    if (!result.ok) throw new Error("Queue unavailable");
    return null;
  }

  const info = await telegram(env.BOT_TOKEN, "getFile", { file_id: file.file_id });
  if (info.file_size > limit) return tooLarge;
  const source = await fetch(
    "https://api.telegram.org/file/bot" + env.BOT_TOKEN + "/" + info.file_path,
  );
  if (!source.ok || !source.body) throw new Error("Download failed");
  const name = (file.file_name || info.file_path.split("/").pop()).replace(
    /[\x00-\x1f\\/]/g,
    "_",
  );
  const key = crypto.randomUUID();
  const body = await source.arrayBuffer();
  if (body.byteLength > limit) return tooLarge;
  const stored = await s3Fetch(s3, key, "PUT", {
    body,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition":
        "attachment; filename*=UTF-8''" + encodeURIComponent(name).replace(/'/g, "%27"),
    },
  });
  if (!stored.ok) {
    console.error("S3 PUT failed", stored.status);
    return "Storage upload failed (HTTP " + stored.status + "). Please resend the file later.";
  }
  return origin + "/f/" + key;
}

async function handleUpdate(env, update, origin) {
  const message = update.message;
  if (!message || message.chat?.type !== "private" || !message.from) return;

  let config = await loadConfig(env);
  let admin = isAdmin(env, config, message.from);
  if (admin && !config.admins.includes(message.from.id)) {
    config = await saveConfig(env, { admins: [message.from.id] });
    admin = true;
  }

  const chatId = message.chat.id;
  const text = String(message.text || "").trim();
  if (text.startsWith("/")) return handleCommand(env, config, admin, message, text);

  const file = pickFile(message);
  if (file) {
    if (!admin && !config.publicUploads) {
      return say(env, chatId, "This bot is private. Ask the admin for access.", message.message_id);
    }
    let reply;
    try {
      reply = await upload(env, config, message, file, origin);
    } catch (error) {
      console.error("Upload failed", error.name, error.message);
      reply = /too big/i.test(error.message) ? tooLarge : "Upload failed. Please resend the file.";
    }
    if (reply) await say(env, chatId, reply, message.message_id);
    return;
  }

  if (!text) return;
  if (admin && config.wizards[chatId]) return wizardInput(env, config, message);
  return say(
    env,
    chatId,
    admin
      ? "Send a file to upload it, or /help for commands."
      : "Send or forward a file and I'll reply with a public download link.",
    message.message_id,
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/telegram" && request.method === "POST") {
      if (
        !env.WEBHOOK_SECRET ||
        request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET
      ) {
        return new Response(null, { status: 403 });
      }
      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("OK");
      }
      try {
        await handleUpdate(env, update, url.origin);
      } catch (error) {
        console.error("Update failed", error.name, error.message);
      }
      return new Response("OK");
    }

    if (["GET", "HEAD"].includes(request.method) && /^\/f\/[a-f0-9-]{36}$/.test(url.pathname)) {
      const key = url.pathname.slice(3);
      const config = await loadConfig(env);
      if (!config.s3) return new Response("Not found", { status: 404 });
      const range = request.headers.get("Range");
      let object;
      try {
        object = await s3Fetch(config.s3, key, request.method, {
          headers: range && /^bytes=\d*-\d*$/.test(range) ? { Range: range } : {},
        });
      } catch (error) {
        console.error("S3 GET failed", error.name, error.message);
        return new Response("Storage unavailable", { status: 502 });
      }
      if (object.ok) {
        const headers = new Headers({
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
          "X-Robots-Tag": "noindex",
          "Content-Type": "application/octet-stream",
          "Content-Disposition": object.headers.get("content-disposition") || "attachment",
        });
        const size = object.headers.get("content-length");
        if (size) headers.set("Content-Length", size);
        headers.set("Accept-Ranges", "bytes");
        if (object.headers.has("content-range")) {
          headers.set("Content-Range", object.headers.get("content-range"));
        }
        return new Response(object.body, { status: object.status, headers });
      }
      if (![403, 404].includes(object.status)) {
        return new Response("Storage unavailable", { status: 502 });
      }
    }

    return new Response("Not found", { status: 404 });
  },
};

// ------------------------------------------------------- MTProto transfer queue

class Transport extends WebSocketTransport {
  async connect(dc, signal) {
    const host = ["", "pluto", "venus", "aurora", "vesta", "flora"][dc.id];
    if (!host) throw new Error("Unsupported Telegram data center");
    const response = await fetch("https://" + host + ".web.telegram.org/apiws", {
      headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "binary" },
      signal,
    });
    if (!response.webSocket) throw new Error("Telegram socket failed");
    response.webSocket.binaryType = "arraybuffer";
    response.webSocket.accept();
    return new WebSocketConnection(response.webSocket);
  }
}

const partSize = 8 * 1024 * 1024;
const query = (id) => "?uploadId=" + encodeURIComponent(id);

export class Transfers {
  constructor(ctx, env) {
    this.db = ctx.storage;
    this.env = env;
  }

  async getConfig() {
    return mergeConfig(this.env, (await this.db.get("config")) || {});
  }

  async patchConfig(patch) {
    const stored = (await this.db.get("config")) || {};
    await this.db.put("config", { ...stored, ...patch });
    return this.getConfig();
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/config") {
      if (request.method === "GET") return Response.json(await this.getConfig());
      if (request.method === "POST") return Response.json(await this.patchConfig(await request.json()));
    }

    if (request.method === "GET") {
      const config = await this.getConfig();
      const jobs = await this.db.list({ prefix: "job:", limit: 10 });
      const report = [];
      for (const job of jobs.values()) {
        const row = {
          size: job.file.file_size,
          parts: job.parts.length,
          failures: job.failures,
          stage: job.stage,
          error: job.error,
        };
        if (job.uploadId && config.s3) {
          const resp = await s3Fetch(config.s3, job.key + query(job.uploadId), "GET");
          row.s3 = resp.status;
          if (resp.ok) {
            row.bytes = [...(await resp.text()).matchAll(/<Size>(\d+)<\/Size>/g)].reduce(
              (total, match) => total + Number(match[1]),
              0,
            );
          }
        }
        report.push(row);
      }
      return Response.json({
        version: 2,
        report,
        session: !!await this.db.get("session"),
        alarm: await this.db.getAlarm(),
        now: Date.now(),
        last: await this.db.get("last"),
      });
    }

    const job = await request.json();
    for (const [key, failed] of await this.db.list({ prefix: "failed:", limit: 50 })) {
      if (
        Date.now() - failed.failedAt > 86400000 ||
        (job.chat === failed.chat && job.file.file_unique_id === failed.file.file_unique_id)
      ) {
        await this.db.delete(key);
      }
    }
    const id = "job:" + job.chat + ":" + job.message;
    if (await this.db.get(id)) return new Response("OK");
    await this.progress(id, job, "Queued for upload · 0%", false);
    await this.db.transaction(async (tx) => {
      if (!await tx.get(id)) {
        await tx.put(id, { ...job, key: crypto.randomUUID(), parts: [], failures: 0 });
      }
      if (await tx.getAlarm() === null) await tx.setAlarm(Date.now());
    });
    return new Response("OK");
  }

  async progress(id, job, text, save = true) {
    if (text === job.statusText) return;
    try {
      const result = await telegram(
        this.env.BOT_TOKEN,
        job.statusId ? "editMessageText" : "sendMessage",
        {
          chat_id: job.chat,
          text,
          message_id: job.statusId,
          link_preview_options: { is_disabled: true },
          ...(!job.statusId && {
            reply_parameters: { message_id: job.message, allow_sending_without_reply: true },
          }),
        },
      );
      job.statusId = result.message_id;
      job.statusText = text;
      job.updated = Date.now();
      if (save) await this.db.put(id, job);
    } catch (error) {
      if (job.reply) {
        if (job.statusId && error.cause === 400) {
          job.statusId = null;
          return this.progress(id, job, text);
        }
        throw error;
      }
    }
  }

  async login() {
    if (this.client) return this.client;
    const { telegram: app } = await this.getConfig();
    if (!app) throw new Error("Telegram app credentials are not configured");
    const platform = new WebPlatform();
    platform.isOnline = () => true;
    platform.log = () => {};
    const client = new TelegramClient({
      apiId: Number(app.apiId),
      apiHash: app.apiHash,
      disableUpdates: true,
      platform,
      storage: new MemoryStorage(),
      crypto: new WebCryptoProvider({ wasmInput: wasm }),
      transport: new Transport(),
    });
    this.client = client;
    const session = (await this.db.get("session")) || this.env.BOT_SESSION;
    await Promise.race([
      client.start({ botToken: this.env.BOT_TOKEN, session }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Login timeout")), 45000)),
    ]);
    await this.db.put("session", await client.exportSession());
    return client;
  }

  async step(id, job) {
    const { file, key, parts } = job;
    const { s3 } = await this.getConfig();
    if (!s3) throw new Error("Storage is not configured");
    job.stage = "login";
    await this.db.put(id, job);
    const client = await this.login();
    job.stage = "init";
    if (!job.uploadId) {
      const name = (file.file_name || "download").replace(/[\x00-\x1f\\/]/g, "_");
      const init = await s3Fetch(s3, key + "?uploads=", "POST", {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition":
            "attachment; filename*=UTF-8''" + encodeURIComponent(name).replace(/'/g, "%27"),
        },
      });
      if (!init.ok) throw new Error("Multipart initiation failed");
      job.uploadId = (await init.text()).match(/<UploadId>([^<]+)<\/UploadId>/)?.[1];
      if (!job.uploadId) throw new Error("Missing upload ID");
      await this.db.put(id, job);
    }
    const target = key + query(job.uploadId);
    const offset = parts.length * partSize;
    if (offset < file.file_size) {
      const end = Math.min(file.file_size, offset + partSize);
      const body = new Uint8Array(end - offset);
      job.stage = "download";
      await this.db.put(id, job);
      let written = 0;
      for await (const chunk of client.downloadAsIterable(documentId(file.file_id), {
        offset,
        fileSize: end,
        partSize: 512,
        stallTimeout: 60000,
        abortSignal: AbortSignal.timeout(120000),
      })) {
        body.set(chunk, written);
        written += chunk.length;
      }
      if (written !== body.length) throw new Error("Incomplete part");
      job.stage = "upload";
      const response = await s3Fetch(s3, target + "&partNumber=" + (parts.length + 1), "PUT", {
        body,
      });
      const tag = response.headers.get("etag");
      if (!response.ok || !tag) throw new Error("Part upload failed");
      parts.push(tag);
      job.failures = 0;
      delete job.error;
      await this.db.put(id, job);
      return;
    }
    const xml = parts
      .map(
        (tag, i) =>
          "<Part><PartNumber>" + (i + 1) + "</PartNumber><ETag>" + tag + "</ETag></Part>",
      )
      .join("");
    const result = await s3Fetch(s3, target, "POST", {
      body: "<CompleteMultipartUpload>" + xml + "</CompleteMultipartUpload>",
      headers: { "Content-Type": "application/xml" },
    });
    if (!result.ok || !(await result.text()).includes("CompleteMultipartUploadResult")) {
      const check = await s3Fetch(s3, key, "HEAD");
      if (!check.ok || Number(check.headers.get("content-length")) !== file.file_size) {
        throw new Error("Completion failed");
      }
    }
    job.reply = job.origin + "/f/" + key;
    await this.db.put(id, job);
  }

  async alarm() {
    const [entry] = await this.db.list({ prefix: "job:", limit: 1 });
    if (!entry) {
      await this.client?.destroy();
      this.client = null;
      return;
    }
    const [id, job] = entry;
    await this.db.setAlarm(Date.now() + 300000);
    let delay = 0;
    try {
      if (!job.reply) {
        if (!job.statusId || job.statusText === "Queued for upload · 0%") {
          await this.progress(id, job, "Preparing upload · 0%");
        }
        await this.step(id, job);
        if (!job.reply) {
          const bytes = Math.min(job.parts.length * partSize, job.file.file_size);
          const pct = Math.floor((bytes * 100) / job.file.file_size);
          if (bytes === job.file.file_size || Date.now() - (job.updated || 0) >= 5000) {
            await this.progress(
              id,
              job,
              bytes === job.file.file_size
                ? "All parts uploaded. Finalizing…"
                : "Uploading " +
                    pct +
                    "% · " +
                    Math.floor(bytes / 1048576) +
                    " of " +
                    Math.ceil(job.file.file_size / 1048576) +
                    " MiB",
            );
          }
        }
      }
      if (job.reply) {
        await this.progress(
          id,
          job,
          job.reply.startsWith("https://") ? "Uploaded 100%\n" + job.reply : job.reply,
        );
        await this.db.delete(id);
      }
    } catch (error) {
      job.error = error.message
        .split("(")[0]
        .replace(/[a-zA-Z0-9_:+/-]{18,}/g, "...")
        .slice(0, 100);
      await this.db.put("last", { stage: job.stage, error: job.error, at: Date.now() });
      console.error("Transfer failed", error.name, job.parts.length, job.failures);
      this.client?.destroy().catch(() => {});
      this.client = null;
      if (++job.failures >= 4) {
        if (job.reply) {
          await this.db.delete(id);
          return this.db.setAlarm(Date.now());
        }
        if (job.uploadId) {
          const { s3 } = await this.getConfig();
          if (s3) await s3Fetch(s3, job.key + query(job.uploadId), "DELETE").catch(() => {});
        }
        await this.db.put("failed:" + id, {
          ...job,
          uploadId: null,
          parts: [],
          failedAt: Date.now(),
        });
        job.reply = "Upload failed during " + job.stage + ". Please resend the file.";
        job.failures = 0;
      }
      await this.db.put(id, job);
      delay = 2000 * 2 ** job.failures;
    }
    await this.db.setAlarm(Date.now() + delay);
  }
}
