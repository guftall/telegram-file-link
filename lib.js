// Shared helpers. This module has no Cloudflare or Node dependencies so it can
// be unit tested with `node --test`.

export const DEFAULT_PREFIX = "telegram";

// Build the base URL and signing details for a bucket. Both path-style
// (https://host/bucket) and virtual-host (https://bucket.host) endpoints are
// supported. A legacy S3_BUCKET_URL environment variable is used as-is.
export function buildS3Target(s3) {
  if (s3.legacyUrl) {
    return {
      base: s3.legacyUrl.replace(/\/+$/, "") + "/" + DEFAULT_PREFIX,
      region: s3.region,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
    };
  }
  const endpoint = new URL(s3.endpoint);
  if (!endpoint.hostname.startsWith(s3.bucket + ".")) {
    endpoint.pathname = endpoint.pathname.replace(/\/+$/, "") + "/" + s3.bucket;
  }
  const prefix = (s3.prefix || DEFAULT_PREFIX).replace(/^\/+|\/+$/g, "");
  return {
    base: endpoint.href.replace(/\/+$/, "") + "/" + prefix,
    region: s3.region,
    accessKeyId: s3.accessKeyId,
    secretAccessKey: s3.secretAccessKey,
  };
}

// Show enough of a secret to recognise it, never enough to use it.
export function mask(value, visible = 3) {
  const text = String(value ?? "");
  if (!text) return "not set";
  if (text.length <= visible + 2) return "•".repeat(text.length);
  return text.slice(0, visible) + "…" + text.slice(-2);
}

// Bot API file IDs with subversion 61 keep the common location fields.
// mtcute rejects the newer trailer before reading those fields, so downgrade
// the two trailing bytes to subversion 58.
export function documentId(id) {
  const raw = atob(id.replace(/-/g, "+").replace(/_/g, "/"));
  if (!raw.endsWith(String.fromCharCode(61, 4))) return id;
  return btoa(raw.slice(0, -2) + String.fromCharCode(58, 4))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function failure(message) {
  return { error: message };
}

export function parseApiId(value) {
  const text = String(value).trim();
  return /^\d{3,12}$/.test(text)
    ? { value: text }
    : failure("API ID must be a number, for example 12345678.");
}

export function parseApiHash(value) {
  const text = String(value).trim().toLowerCase();
  return /^[a-f0-9]{32}$/.test(text)
    ? { value: text }
    : failure("API hash must be 32 hexadecimal characters.");
}

export function parseEndpoint(value) {
  const text = String(value).trim();
  try {
    const url = new URL(text.includes("://") ? text : "https://" + text);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      return failure("Endpoint must be an HTTPS URL without credentials, query or fragment.");
    }
    return { value: url.href.replace(/\/+$/, "") };
  } catch {
    return failure("That is not a valid URL.");
  }
}

export function parseRegion(value) {
  const text = String(value).trim();
  return /^[a-z0-9][a-z0-9-]{1,31}$/i.test(text)
    ? { value: text.toLowerCase() }
    : failure("Region must be 2-32 letters, digits or dashes, for example us-east-1.");
}

export function parseBucket(value) {
  const text = String(value).trim();
  return /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/.test(text)
    ? { value: text }
    : failure("Bucket names use 3-63 lowercase letters, digits, dots, dashes or underscores.");
}

export function parseCredential(value, label) {
  const text = String(value).trim();
  if (text.length < 3 || text.length > 256 || /[\s\x00-\x1f]/.test(text)) {
    return failure(label + " must be 3-256 characters without spaces.");
  }
  return { value: text };
}

export function parsePrefix(value) {
  const text = String(value).trim().replace(/^\/+|\/+$/g, "");
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(text)) {
    return failure("Prefix must be 1-64 letters, digits, dots, dashes or underscores.");
  }
  return { value: text };
}
