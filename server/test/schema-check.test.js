import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSchema } from "../lib/schema-check.js";

const schema = {
  type: "object",
  minProperties: 1,
  required: ["name"],
  properties: {
    name: { type: "string", minLength: 1, maxLength: 32, pattern: "^[a-z]+$" },
    mode: { type: "string", enum: ["plan", "auto"] },
    step: { type: "number", minimum: 0, maximum: 10, multipleOf: 0.5 },
    tags: { type: "array", maxItems: 2, uniqueItems: true, items: { type: "string", maxLength: 16 } },
    options: { type: "object", properties: { quiet: { type: "boolean" } } },
  },
};

test("a valid value passes", () => {
  assert.doesNotThrow(() => checkSchema(schema, { name: "dev", mode: "plan", step: 1.5, tags: ["a", "b"], options: { quiet: true } }, "command"));
});

test("an unknown top-level key is named in the error", () => {
  assert.throws(() => checkSchema(schema, { name: "dev", polling: true }, "command"), { message: "Unknown command argument: polling." });
});

test("an unknown nested key is named with its parent field", () => {
  assert.throws(() => checkSchema(schema, { name: "dev", options: { execute: "command" } }, "command"), { message: "Unknown options argument: execute." });
});

test("the echoed key drops control characters and is capped at 64 characters", () => {
  assert.throws(() => checkSchema(schema, { name: "dev", "bad\nkey\u0000\u2028": 1 }, "command"), { message: "Unknown command argument: badkey." });
  const long = "k".repeat(200);
  assert.throws(() => checkSchema(schema, { name: "dev", [long]: 1 }, "command"), { message: `Unknown command argument: ${"k".repeat(64)}...` + "." });
});

test("a missing required key and an empty object are refused", () => {
  assert.throws(() => checkSchema(schema, { mode: "plan" }, "command"), { message: "name is required." });
  assert.throws(() => checkSchema(schema, {}, "command"), { message: "command must include a setting." });
  assert.throws(() => checkSchema(schema, [], "command"), { message: "command must be an object." });
});

test("arrays enforce maxItems and uniqueItems", () => {
  assert.throws(() => checkSchema(schema, { name: "dev", tags: ["a", "b", "c"] }, "command"), { message: "Invalid tags." });
  assert.throws(() => checkSchema(schema, { name: "dev", tags: ["a", "a"] }, "command"), { message: "tags must contain unique items." });
});

test("numbers enforce multipleOf and bounds", () => {
  assert.throws(() => checkSchema(schema, { name: "dev", step: 1.25 }, "command"), { message: "Invalid step." });
  assert.throws(() => checkSchema(schema, { name: "dev", step: 11 }, "command"), { message: "Invalid step." });
  assert.throws(() => checkSchema(schema, { name: "dev", step: Number.NaN }, "command"), { message: "Invalid step." });
});

test("strings enforce pattern and enum", () => {
  assert.throws(() => checkSchema(schema, { name: "Dev1" }, "command"), { message: "Invalid name." });
  assert.throws(() => checkSchema(schema, { name: "dev", mode: "yolo" }, "command"), { message: "Invalid mode." });
});
