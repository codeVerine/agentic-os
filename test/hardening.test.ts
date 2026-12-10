import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AosError } from "../src/errors.ts";
import { DEFAULT_PIDS_LIMIT, describeTuning, memoryBytes, sandboxTuning } from "../src/hardening.ts";

describe("sandboxTuning", () => {
  test("defaults to the process limit only", () => {
    assert.deepEqual(sandboxTuning({}), { pidsLimit: DEFAULT_PIDS_LIMIT });
    assert.equal(describeTuning(sandboxTuning({})), `pids ${DEFAULT_PIDS_LIMIT} (default)`);
  });

  test("passes a single network and several comma-separated networks through", () => {
    assert.equal(sandboxTuning({ AOS_NETWORK: "isolated" }).network, "isolated");
    assert.deepEqual(sandboxTuning({ AOS_NETWORK: "a, b" }).network, ["a", "b"]);
  });

  test("accepts a positive CPU limit and rejects the rest", () => {
    assert.equal(sandboxTuning({ AOS_CPUS: "2" }).cpus, 2);
    assert.equal(sandboxTuning({ AOS_CPUS: "1.5" }).cpus, 1.5);
    for (const bad of ["0", "-1", "many"]) assert.throws(() => sandboxTuning({ AOS_CPUS: bad }), AosError);
  });

  test("accepts a Docker memory size and rejects the rest", () => {
    for (const good of ["8g", "512m", "1.5G", "1073741824", "6m", "0.0078125g"]) assert.equal(sandboxTuning({ AOS_MEMORY: good }).memory, good);
    for (const bad of ["0", "0g", "-1g", "8 g", "8gb", "lots", "8g --privileged"]) {
      assert.throws(() => sandboxTuning({ AOS_MEMORY: bad }), AosError, bad);
    }
  });

  test("rejects sizes Docker would truncate to no cap or refuse below its 6MB minimum", () => {
    for (const bad of ["0.5b", "1.5", "5m", "0.005g"]) assert.throws(() => sandboxTuning({ AOS_MEMORY: bad }), AosError, bad);
    assert.equal(memoryBytes("6m"), 6 * 1024 * 1024);
    assert.equal(memoryBytes("0.5b"), undefined);
    assert.equal(memoryBytes("0.0078125g"), 8 * 1024 * 1024);
  });

  test("accepts a positive whole process limit and rejects the rest", () => {
    assert.equal(sandboxTuning({ AOS_PIDS_LIMIT: "512" }).pidsLimit, 512);
    assert.equal(sandboxTuning({ AOS_PIDS_LIMIT: "8" }).pidsLimit, 8);
    for (const bad of ["0", "-1", "1", "7", "1.5", "unlimited", "08"]) assert.throws(() => sandboxTuning({ AOS_PIDS_LIMIT: bad }), AosError, bad);
  });

  test("summarises tuning for doctor", () => {
    assert.equal(
      describeTuning({ network: "isolated", cpus: 2, memory: "8g", pidsLimit: 512 }),
      "network isolated; cpus 2; memory 8g; pids 512",
    );
  });
});
