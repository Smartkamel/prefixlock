import { describe, expect, test } from "bun:test";
import { validateAgainstJsonSchema } from "../src/validator.js";

describe("Zero Dependency JSON Schema Validator", () => {
  test("validates primitive types, integer vs number, nullability, and const", () => {
    expect(validateAgainstJsonSchema(42, { type: "integer" })).toEqual([]);
    expect(validateAgainstJsonSchema(42.5, { type: "integer" }).length).toBe(1);
    expect(validateAgainstJsonSchema(42.5, { type: "number" })).toEqual([]);
    expect(validateAgainstJsonSchema(null, { type: ["string", "null"] })).toEqual([]);
    expect(validateAgainstJsonSchema(123, { type: ["string", "null"] }).length).toBe(1);
    expect(validateAgainstJsonSchema("v1", { const: "v1" })).toEqual([]);
    expect(validateAgainstJsonSchema("v2", { const: "v1" }).length).toBe(1);
  });

  test("validates nested objects, required keys, additionalProperties, arrays, anyOf, and oneOf", () => {
    const schema = {
      type: "object",
      properties: {
        tags: { type: "array", minItems: 1, maxItems: 2, items: { type: "string", minLength: 2 } },
        mode: { anyOf: [{ type: "string", enum: ["fast", "deep"] }, { type: "integer", minimum: 1 }] },
        choice: { oneOf: [{ type: "number", minimum: 0 }, { type: "number", maximum: 10 }] }
      },
      required: ["tags"],
      additionalProperties: false
    };

    expect(
      validateAgainstJsonSchema({ tags: ["ab"], mode: "fast", choice: 25 }, schema)
    ).toEqual([]);

    const errs = validateAgainstJsonSchema(
      { tags: ["a", "bb", "cc"], mode: false, choice: 5, extra: true },
      schema
    );
    expect(errs.some((e) => e.includes("maxItems"))).toBe(true);
    expect(errs.some((e) => e.includes("minLength"))).toBe(true);
    expect(errs.some((e) => e.includes("anyOf"))).toBe(true);
    expect(errs.some((e) => e.includes("oneOf"))).toBe(true);
    expect(errs.some((e) => e.includes("additional property"))).toBe(true);
  });
});
