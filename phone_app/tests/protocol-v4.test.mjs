import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { decodeLine, encodeLine, ProtocolError, ProtocolGuard } from "../protocol-v4.mjs";

// The original shared fixture corpus was not included in the supplied archive.
let fixtures = null;
try { fixtures = JSON.parse(await readFile(new URL("../../protocol/fixtures/v4.json", import.meta.url), "utf8")); }
catch (error) { if (error.code !== "ENOENT") throw error; }
const fixtureTest = (name, fn) => test(name, {skip: fixtures ? false : "Shared fixture file not included in source archive"}, fn);

fixtureTest("browser-compatible v4 validator agrees with every shared valid fixture", () => {
  assert.equal(fixtures.protocol_version, 4);
  for (const fixture of fixtures.valid) {
    assert.deepEqual(decodeLine(encodeLine(fixture.message)), fixture.message, fixture.name);
  }
});

fixtureTest("browser-compatible v4 validator rejects every shared invalid fixture", () => {
  for (const fixture of fixtures.invalid) {
    assert.throws(() => encodeLine(fixture.message), ProtocolError, fixture.name);
  }
});

fixtureTest("v4 parser matches shared raw-number and duplicate-key cases", () => {
  for (const fixture of fixtures.raw_valid) assert.doesNotThrow(() => decodeLine(fixture.line), fixture.name);
  for (const fixture of fixtures.raw_invalid) assert.throws(() => decodeLine(fixture.line), ProtocolError, fixture.name);
});

fixtureTest("receiver guard matches shared freshness, replay, and correlation cases", () => {
  for (const fixture of fixtures.delivery_cases) {
    const guard = new ProtocolGuard();
    const outcomes = fixture.steps.map((step) => {
      const message = { ...fixtures.valid[step.message_valid_index].message, ...step.overrides };
      try {
        guard.accept(message, {
          age_ms: step.age_ms,
          expected_correlation_id: step.expected_correlation_id ?? null,
          expected_session_id: step.expected_session_id ?? null,
        });
        return true;
      } catch (error) {
        assert.ok(error instanceof ProtocolError, fixture.name);
        return false;
      }
    });
    assert.deepEqual(outcomes, fixture.accepted, fixture.name);
  }
});

fixtureTest("v4 parser rejects bad UTF-8 and fixture oversize", () => {
  assert.throws(() => decodeLine(new Uint8Array([0xff])), ProtocolError);
  for (const fixture of fixtures.size_limit_cases) {
    const input = new Uint8Array(fixture.bytes);
    assert.throws(() => decodeLine(input), ProtocolError, fixture.name);
  }
});
