import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { decodeLine, encodeLine, ProtocolError } from "../protocol.mjs";

// The original shared fixture corpus was not included in the supplied archive.
let fixtures = null;
try { fixtures = JSON.parse(await readFile(new URL("../../protocol/fixtures/v2.json", import.meta.url), "utf8")); }
catch (error) { if (error.code !== "ENOENT") throw error; }
const fixtureTest = (name, fn) => test(name, {skip: fixtures ? false : "Shared fixture file not included in source archive"}, fn);

fixtureTest("browser-compatible v2 parser agrees with the shared valid fixtures", () => {
  assert.equal(fixtures.protocol_version, 2);
  for (const fixture of fixtures.valid) {
    assert.deepEqual(decodeLine(encodeLine(fixture.message)), fixture.message, fixture.name);
  }
});

fixtureTest("browser-compatible v2 parser rejects every shared invalid fixture", () => {
  for (const fixture of fixtures.invalid) {
    assert.throws(() => encodeLine(fixture.message), ProtocolError, fixture.name);
  }
});

test("browser-compatible v2 parser rejects duplicate keys, bad UTF-8, and oversized lines", () => {
  assert.throws(() => decodeLine('{"v":2,"v":2,"type":"heartbeat","source":"uno_q","session":"s","seq":0,"sent_uptime_ms":0,"payload":{}}'), /duplicate JSON key/);
  assert.throws(() => decodeLine(new Uint8Array([0xff])), /UTF-8/);
  assert.throws(() => encodeLine({ v: 2, type: "hello", source: "phone", session: "s", seq: 0, sent_uptime_ms: 0, payload: { capabilities: ["x".repeat(5000)] } }), /maximum line size/);
});
