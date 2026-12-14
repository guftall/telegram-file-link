import test from "node:test";
import assert from "node:assert/strict";
import {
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
} from "../lib.js";

const credentials = {
  region: "us-east-1",
  accessKeyId: "access",
  secretAccessKey: "secret",
};

test("path-style endpoint appends the bucket", () => {
  const target = buildS3Target({
    ...credentials,
    endpoint: "https://s3.example.com",
    bucket: "my-bucket",
  });
  assert.equal(target.base, "https://s3.example.com/my-bucket/telegram");
});

test("virtual-host endpoint keeps the bucket in the host", () => {
  const target = buildS3Target({
    ...credentials,
    endpoint: "https://my-bucket.s3.example.com",
    bucket: "my-bucket",
  });
  assert.equal(target.base, "https://my-bucket.s3.example.com/telegram");
});

test("custom prefix is trimmed", () => {
  const target = buildS3Target({
    ...credentials,
    endpoint: "https://s3.example.com",
    bucket: "my-bucket",
    prefix: "/files/",
  });
  assert.equal(target.base, "https://s3.example.com/my-bucket/files");
});

test("endpoint path is preserved", () => {
  const target = buildS3Target({
    ...credentials,
    endpoint: "https://host.example/storage",
    bucket: "my-bucket",
  });
  assert.equal(target.base, "https://host.example/storage/my-bucket/telegram");
});

test("legacy bucket URL is used as-is", () => {
  const target = buildS3Target({
    ...credentials,
    legacyUrl: "https://example.com/bucket/",
  });
  assert.equal(target.base, "https://example.com/bucket/telegram");
});

test("mask reveals only the edges", () => {
  assert.equal(mask("AKIA1234567890"), "AKI…90");
  assert.equal(mask(""), "not set");
  assert.equal(mask("abc"), "•••");
});

test("document ID subversion is downgraded to 58", () => {
  const raw = Buffer.from([1, 2, 3, 61, 4]);
  const id = raw.toString("base64url");
  const result = Buffer.from(documentId(id), "base64url");
  assert.deepEqual([...result], [1, 2, 3, 58, 4]);
});

test("document ID without the new trailer is unchanged", () => {
  const id = Buffer.from([9, 9, 9, 9]).toString("base64url");
  assert.equal(documentId(id), id);
});

test("validators accept good values", () => {
  assert.deepEqual(parseApiId("12345678"), { value: "12345678" });
  assert.deepEqual(parseApiHash("A".repeat(32)), { value: "a".repeat(32) });
  assert.deepEqual(parseEndpoint("s3.example.com"), { value: "https://s3.example.com" });
  assert.deepEqual(parseRegion("IR-THR-AT1"), { value: "ir-thr-at1" });
  assert.deepEqual(parseBucket("my-bucket"), { value: "my-bucket" });
  assert.deepEqual(parsePrefix("/files/"), { value: "files" });
  assert.deepEqual(parseCredential("abc123", "Access key ID"), { value: "abc123" });
});

test("validators reject bad values", () => {
  assert.ok(parseApiId("abc").error);
  assert.ok(parseApiHash("short").error);
  assert.ok(parseEndpoint("http://s3.example.com").error);
  assert.ok(parseEndpoint("https://user:pass@s3.example.com").error);
  assert.ok(parseRegion("-").error);
  assert.ok(parseBucket("BadBucket").error);
  assert.ok(parsePrefix("").error);
  assert.ok(parseCredential("has space", "Secret").error);
});
