import assert from "node:assert/strict"
import { test } from "node:test"
import { annotation, argumentHeaders } from "../src/shared/headers.ts"

const marked = (name: unknown = "X-Test", type: unknown = "string") => ({ type, [annotation]: name })
const property = (schema: unknown) => ({ type: "object", properties: { value: schema } })

const singleApplicators = [
  "items",
  "additionalItems",
  "additionalProperties",
  "unevaluatedItems",
  "unevaluatedProperties",
  "propertyNames",
  "contentSchema",
  "contains",
  "not",
  "if",
  "then",
  "else",
]
const arrayApplicators = ["allOf", "anyOf", "oneOf", "prefixItems"]
const mapApplicators = ["$defs", "definitions", "patternProperties", "dependentSchemas", "dependencies"]
const applicatorCases: { keyword: string; wrap: (child: unknown) => unknown }[] = [
  ...singleApplicators.map((keyword) => ({ keyword, wrap: (child: unknown) => ({ [keyword]: child }) })),
  ...arrayApplicators.map((keyword) => ({ keyword, wrap: (child: unknown) => ({ [keyword]: [child] }) })),
  ...mapApplicators.map((keyword) => ({ keyword, wrap: (child: unknown) => ({ [keyword]: { branch: child } }) })),
  { keyword: "items (array form)", wrap: (child: unknown) => ({ items: [child] }) },
  { keyword: "extends (single form)", wrap: (child: unknown) => ({ extends: child }) },
  { keyword: "extends (array form)", wrap: (child: unknown) => ({ extends: [child] }) },
]

for (const { keyword, wrap } of applicatorCases) {
  test(`applicator table: ${keyword} visits unreachable schemas`, () => {
    assert.throws(() => argumentHeaders(wrap(marked()), { branch: "dynamic-value" }), /Invalid MCP header annotation/)
    assert.deepEqual(argumentHeaders(wrap({ type: "string" }), {}), {})
  })
}

test("applicator table: properties preserves reachable nested mappings", () => {
  const schema = {
    type: "object",
    properties: {
      region: marked("Region"),
      retries: marked("Retries", "integer"),
      enabled: marked("Enabled", "boolean"),
      missing: marked("Missing"),
      nullValue: marked("NullValue"),
      nested: { type: "object", properties: { city: marked("City") } },
    },
  }
  assert.deepEqual(
    argumentHeaders(schema, {
      region: "us-west1",
      retries: 42,
      enabled: false,
      missing: undefined,
      nullValue: null,
      nested: { city: "Hannover" },
    }),
    {
      "Mcp-Param-Region": "us-west1",
      "Mcp-Param-Retries": "42",
      "Mcp-Param-Enabled": "false",
      "Mcp-Param-City": "Hannover",
    },
  )
})

test("applicator table: non-object properties maps are rejected", () => {
  for (const properties of [[marked()], null, true])
    assert.throws(
      () => argumentHeaders({ properties }, { 0: "[REDACTED:known:aff748a09d8f]" }),
      /Invalid MCP input schema properties/,
    )
})

test("applicator table: dependencies accepts property names", () => {
  assert.deepEqual(argumentHeaders({ dependencies: { creditCard: ["billingAddress"], name: "other" } }, {}), {})
})

for (const keyword of ["$ref", "$dynamicRef", "$recursiveRef"]) {
  test(`reference table: ${keyword} is explicitly rejected`, () => {
    for (const value of ["#", "#/$defs/value", "https://example.com/schema.json", undefined]) {
      assert.throws(
        () => argumentHeaders({ [keyword]: value, $defs: { value: marked() } }, { value: "dynamic-value" }),
        /MCP input schema references are not supported/,
      )
    }
  })
}

test("reference table: cyclic local references are rejected before traversal", () => {
  const schema: Record<string, unknown> = {}
  schema.$ref = "#"
  schema.$defs = { self: schema }
  assert.throws(() => argumentHeaders(schema, {}), /MCP input schema references are not supported/)
})

test("extension keyword table: annotated objects and arrays fail closed", () => {
  for (const wrap of [(child: unknown) => ({ "x-custom": child }), (child: unknown) => ({ "x-custom": [child] })]) {
    assert.throws(() => argumentHeaders(wrap(marked()), {}), /Invalid MCP header annotation/)
    assert.deepEqual(argumentHeaders(wrap({ nested: { type: "string" } }), {}), {})
  }
})

test("array table: own annotation and reference keys are rejected", () => {
  for (const key of [annotation, "$ref", "$dynamicRef", "$recursiveRef"]) {
    const array = Object.assign([], { [key]: key === annotation ? "X-Test" : "#" })
    const error = key === annotation ? /Invalid MCP header annotation/ : /MCP input schema references are not supported/
    for (const schema of [array, { "x-custom": array }, { allOf: [array] }])
      assert.throws(() => argumentHeaders(schema, {}), error)
  }
})

test("array table: non-enumerable elements are traversed", () => {
  const array = Object.defineProperty([], "0", { value: marked() })
  for (const schema of [array, { allOf: [array] }, { items: array }, { "x-custom": array }])
    assert.throws(() => argumentHeaders(schema, {}), /Invalid MCP header annotation/)
})

test("extension keyword table: schema-like data without annotations is accepted", () => {
  assert.deepEqual(argumentHeaders({ "x-meta": { properties: null } }, {}), {})
  const schema = {
    properties: { value: marked() },
    "x-meta": {
      nested: { properties: [{ type: "string" }], dependencies: { field: "other" } },
    },
  }
  assert.deepEqual(argumentHeaders(schema, { value: "[REDACTED:known:aff748a09d8f]" }), {
    "Mcp-Param-X-Test": "[REDACTED:known:aff748a09d8f]",
  })
})

test("non-schema table: instance data is not traversed as schemas", () => {
  for (const keyword of ["const", "default", "example"])
    assert.deepEqual(argumentHeaders({ [keyword]: marked() }, {}), {})
  for (const keyword of ["enum", "examples"]) assert.deepEqual(argumentHeaders({ [keyword]: [marked()] }, {}), {})
})

test("legacy type table: schema forms are visited and string arrays are ignored", () => {
  for (const keyword of ["type", "disallow"]) {
    assert.throws(() => argumentHeaders({ [keyword]: marked() }, {}), /Invalid MCP header annotation/)
    assert.throws(() => argumentHeaders({ [keyword]: ["string", marked()] }, {}), /Invalid MCP header annotation/)
    assert.deepEqual(argumentHeaders({ [keyword]: ["string", "null"] }, {}), {})
  }
})

test("reference table: legacy extends URIs are explicitly rejected", () => {
  for (const value of ["https://example.com/schema.json", ["https://example.com/schema.json"]]) {
    assert.throws(() => argumentHeaders({ extends: value }, {}), /MCP input schema references are not supported/)
  }
})

test("dynamic values under unreachable applicators are rejected", () => {
  const schema = property({
    type: "object",
    oneOf: [{ type: "object", properties: { token: marked("Token") } }],
  })
  assert.throws(() => argumentHeaders(schema, { value: { token: "dynamic-value" } }), /Invalid MCP header annotation/)
})

test("duplicate header names are case-insensitive across nested properties", () => {
  const schema = {
    type: "object",
    properties: {
      first: marked("X-Region"),
      nested: { type: "object", properties: { second: marked("x-region") } },
    },
  }
  assert.throws(() => argumentHeaders(schema, {}), /Invalid MCP header annotation/)
})

const invalidAnnotations: [string, unknown][] = [
  ["root annotation", marked()],
  ["empty name", property(marked(""))],
  ["invalid token", property(marked("Bad Name"))],
  ["non-string name", property(marked(42))],
  ["undefined name", property({ type: "string", [annotation]: undefined })],
  ["number type", property(marked("X-Test", "number"))],
  ["object type", property(marked("X-Test", "object"))],
  ["missing type", property({ [annotation]: "X-Test" })],
  ["single-element array type", property({ type: ["string"], [annotation]: "X-Test" })],
  ["union type", property({ type: ["string", "null"], [annotation]: "X-Test" })],
]
for (const [name, schema] of invalidAnnotations) {
  test(`invalid annotation table: ${name}`, () => {
    assert.throws(() => argumentHeaders(schema, { value: "dynamic-value" }), /Invalid MCP header annotation/)
  })
}

for (const value of [1.5, Number.MAX_SAFE_INTEGER + 1, {}, []]) {
  test(`invalid dynamic value table: ${JSON.stringify(value)}`, () => {
    assert.throws(() => argumentHeaders(property(marked()), { value }), /Invalid MCP header value/)
  })
}

function nested(count: number, wrap: (child: unknown) => unknown, leaf: unknown = { type: "string" }) {
  let node = leaf
  for (let index = 0; index < count; index++) node = wrap(node)
  return node
}

const depthCases: [string, (child: unknown) => unknown][] = [
  ["properties", (child) => ({ type: "object", properties: { branch: child } })],
  ["single applicator", (child) => ({ unevaluatedProperties: child })],
  ["array applicator", (child) => ({ allOf: [child] })],
  ["map applicator", (child) => ({ $defs: { branch: child } })],
  ["extension keyword", (child) => ({ "x-custom": child })],
]
for (const [name, wrap] of depthCases) {
  test(`depth table: ${name} allows depth 64 and rejects depth 65`, () => {
    assert.doesNotThrow(() => argumentHeaders(nested(64, wrap), {}))
    assert.throws(() => argumentHeaders(nested(65, wrap), {}), /MCP input schema is too deeply nested/)
  })
}

test("depth table: boolean schema leaves are depth-checked", () => {
  const wrap = (child: unknown) => ({ type: "object", properties: { branch: child } })
  assert.doesNotThrow(() => argumentHeaders(nested(64, wrap, true), {}))
  assert.throws(() => argumentHeaders(nested(65, wrap, true), {}), /MCP input schema is too deeply nested/)
})

test("depth table: non-schema containers and dependency names do not consume schema depth", () => {
  const wrap = (child: unknown) => ({ type: "object", properties: { branch: child } })
  const leaf = {
    type: ["string", "null"],
    required: [],
    dependencies: { field: ["other"], single: "other" },
    deprecated: false,
    title: "leaf",
  }
  assert.doesNotThrow(() => argumentHeaders(nested(64, wrap, leaf), {}))
})

test("depth table: cyclic extension objects are bounded", () => {
  const schema: Record<string, unknown> = {}
  schema["x-custom"] = schema
  assert.throws(() => argumentHeaders(schema, {}), /MCP input schema is too deeply nested/)
})
