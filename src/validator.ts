import { canonicalizeJson, isPlainObject } from "./canonical.js";

function matchesPrimitiveType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return true;
  }
}

function deepEqualCanonical(a: unknown, b: unknown): boolean {
  return canonicalizeJson(a) === canonicalizeJson(b);
}

/**
 * Lightweight zero dependency JSON Schema structural validator for MCP
 * `inputSchema` and `outputSchema` checks during offline and live cassette replay.
 */
export function validateAgainstJsonSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path = "$"
): string[] {
  const errors: string[] = [];

  if ("const" in schema) {
    if (!deepEqualCanonical(value, schema["const"])) {
      errors.push(`${path}: expected constant ${JSON.stringify(schema["const"])}`);
      return errors;
    }
  }

  if (Array.isArray(schema["enum"])) {
    const allowed = schema["enum"];
    if (!allowed.some((candidate) => deepEqualCanonical(value, candidate))) {
      errors.push(`${path}: value ${JSON.stringify(value)} is not in enum ${JSON.stringify(allowed)}`);
    }
  }

  const rawType = schema["type"];
  if (typeof rawType === "string") {
    if (!matchesPrimitiveType(value, rawType)) {
      errors.push(`${path}: expected type "${rawType}", got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`);
      return errors;
    }
  } else if (Array.isArray(rawType)) {
    const allowedTypes = rawType.filter((t): t is string => typeof t === "string");
    if (allowedTypes.length > 0 && !allowedTypes.some((t) => matchesPrimitiveType(value, t))) {
      errors.push(`${path}: expected one of types [${allowedTypes.join(", ")}]`);
      return errors;
    }
  }

  if (Array.isArray(schema["anyOf"])) {
    const subSchemas = schema["anyOf"].filter(isPlainObject);
    if (subSchemas.length > 0) {
      const ok = subSchemas.some((sub) => validateAgainstJsonSchema(value, sub, path).length === 0);
      if (!ok) {
        errors.push(`${path}: value did not match any branch of anyOf`);
      }
    }
  }

  if (Array.isArray(schema["oneOf"])) {
    const subSchemas = schema["oneOf"].filter(isPlainObject);
    if (subSchemas.length > 0) {
      const matches = subSchemas.filter(
        (sub) => validateAgainstJsonSchema(value, sub, path).length === 0
      ).length;
      if (matches !== 1) {
        errors.push(`${path}: value matched ${matches} branches of oneOf (expected exactly 1)`);
      }
    }
  }

  if (typeof value === "string") {
    if (typeof schema["minLength"] === "number" && value.length < schema["minLength"]) {
      errors.push(`${path}: string length ${value.length} is below minLength ${schema["minLength"]}`);
    }
    if (typeof schema["maxLength"] === "number" && value.length > schema["maxLength"]) {
      errors.push(`${path}: string length ${value.length} exceeds maxLength ${schema["maxLength"]}`);
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema["minimum"] === "number" && value < schema["minimum"]) {
      errors.push(`${path}: value ${value} is below minimum ${schema["minimum"]}`);
    }
    if (typeof schema["maximum"] === "number" && value > schema["maximum"]) {
      errors.push(`${path}: value ${value} exceeds maximum ${schema["maximum"]}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema["minItems"] === "number" && value.length < schema["minItems"]) {
      errors.push(`${path}: array length ${value.length} is below minItems ${schema["minItems"]}`);
    }
    if (typeof schema["maxItems"] === "number" && value.length > schema["maxItems"]) {
      errors.push(`${path}: array length ${value.length} exceeds maxItems ${schema["maxItems"]}`);
    }
    if (isPlainObject(schema["items"])) {
      const itemSchema = schema["items"];
      for (let i = 0; i < value.length; i += 1) {
        errors.push(...validateAgainstJsonSchema(value[i], itemSchema, `${path}[${i}]`));
      }
    }
  }

  if (isPlainObject(value)) {
    const required = Array.isArray(schema["required"])
      ? schema["required"].filter((r): r is string => typeof r === "string")
      : [];
    for (const reqKey of required) {
      if (!(reqKey in value) || value[reqKey] === undefined) {
        errors.push(`${path}.${reqKey}: missing required property`);
      }
    }

    const props = isPlainObject(schema["properties"]) ? schema["properties"] : {};
    for (const [key, propVal] of Object.entries(value)) {
      const propSchema = props[key];
      if (isPlainObject(propSchema)) {
        errors.push(...validateAgainstJsonSchema(propVal, propSchema, `${path}.${key}`));
      } else if (schema["additionalProperties"] === false) {
        errors.push(`${path}.${key}: unexpected additional property`);
      } else if (isPlainObject(schema["additionalProperties"])) {
        errors.push(
          ...validateAgainstJsonSchema(
            propVal,
            schema["additionalProperties"],
            `${path}.${key}`
          )
        );
      }
    }
  }

  return errors;
}
