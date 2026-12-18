import type { StandardJSONSchemaV1, StandardSchemaV1 } from "@standard-schema/spec"
import { type Attrs, type MarkType, NodeType, type Schema } from "prosemirror-model"

import {
  type AttrSpecs,
  attrSpecs,
  completeAttrs,
  deepEqual,
  own,
  refuseInvalidAttrs,
} from "../attrs"
import { Refusal } from "../refusal"
import { xmlAttribute } from "./escape"

export type AttrSchema = StandardSchemaV1 & StandardJSONSchemaV1

type AttrFormat = "text" | "json"

interface AttrContract {
  readonly formats: ReadonlyMap<string, AttrFormat>
  readonly validate: AttrSchema
}

export type AttrContracts = ReadonlyMap<NodeType | MarkType, AttrContract>

declare module "prosemirror-model" {
  interface NodeSpec {
    /** Block attributes owned by the host, omitted from XML and preserved on rewrite. */
    managedBlockAttrs?: readonly string[]
  }
}

export const ID_ATTRIBUTE = "id"

/** A block's `id` in the XML is its ElementId, so a block attr named `id` is neither shown nor read. */
function visibleSpecs(type: NodeType | MarkType): AttrSpecs {
  const specs = attrSpecs(type)
  if (!(type instanceof NodeType) || type.isInline) return specs
  return Object.fromEntries(
    Object.entries(specs).filter(
      ([name]) => name !== ID_ATTRIBUTE && !type.spec.managedBlockAttrs?.includes(name),
    ),
  )
}

function visibleDefaults(type: NodeType | MarkType): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(visibleSpecs(type))
      .filter(([, spec]) => Object.hasOwn(spec, "default"))
      .map(([name, spec]) => [name, spec.default]),
  )
}

type JsonSchemaObject = Record<string, unknown>
type JsonSchema = JsonSchemaObject | boolean

interface ValueKinds {
  readonly acceptsString: boolean
  readonly acceptsNonString: boolean
  readonly acceptsNull: boolean
}

const NEVER_KINDS: ValueKinds = {
  acceptsString: false,
  acceptsNonString: false,
  acceptsNull: false,
}

const UNKNOWN_KINDS: ValueKinds = {
  acceptsString: true,
  acceptsNonString: true,
  acceptsNull: true,
}

function unionKinds(a: ValueKinds, b: ValueKinds): ValueKinds {
  return {
    acceptsString: a.acceptsString || b.acceptsString,
    acceptsNonString: a.acceptsNonString || b.acceptsNonString,
    acceptsNull: a.acceptsNull || b.acceptsNull,
  }
}

function intersectKinds(a: ValueKinds, b: ValueKinds): ValueKinds {
  return {
    acceptsString: a.acceptsString && b.acceptsString,
    acceptsNonString: a.acceptsNonString && b.acceptsNonString,
    acceptsNull: a.acceptsNull && b.acceptsNull,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function resolveRef(root: JsonSchemaObject, ref: string): JsonSchema | undefined {
  if (ref === "#") return root
  if (!ref.startsWith("#/")) return undefined
  let current: unknown = root
  for (const part of ref.slice(2).split("/")) {
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~")
    if (!isRecord(current) || !Object.hasOwn(current, key)) return undefined
    current = current[key]
  }
  return typeof current === "boolean" || isRecord(current) ? current : undefined
}

function kindsOfValue(value: unknown): ValueKinds {
  if (value === null) return { acceptsString: false, acceptsNonString: false, acceptsNull: true }
  if (typeof value === "string")
    return { acceptsString: true, acceptsNonString: false, acceptsNull: false }
  return { acceptsString: false, acceptsNonString: true, acceptsNull: false }
}

function kindsOfTypeName(typeName: string): ValueKinds {
  if (typeName === "string")
    return { acceptsString: true, acceptsNonString: false, acceptsNull: false }
  if (typeName === "null")
    return { acceptsString: false, acceptsNonString: false, acceptsNull: true }
  return { acceptsString: false, acceptsNonString: true, acceptsNull: false }
}

function analyzeSchema(
  schema: JsonSchema,
  root: JsonSchemaObject,
  seen: ReadonlySet<string> = new Set(),
): ValueKinds {
  if (schema === true) return UNKNOWN_KINDS
  if (schema === false) return NEVER_KINDS

  let kinds = UNKNOWN_KINDS

  if (typeof schema.$ref === "string") {
    if (seen.has(schema.$ref)) return NEVER_KINDS
    const target = resolveRef(root, schema.$ref)
    if (target !== undefined) {
      const nextSeen = new Set(seen)
      nextSeen.add(schema.$ref)
      kinds = intersectKinds(kinds, analyzeSchema(target, root, nextSeen))
    }
  }

  if (Object.hasOwn(schema, "not")) {
    const negated = schema.not
    if (negated === true || (isRecord(negated) && Object.keys(negated).length === 0)) {
      return NEVER_KINDS
    }
  }

  if (Object.hasOwn(schema, "const")) {
    kinds = intersectKinds(kinds, kindsOfValue(schema.const))
  }

  if (Array.isArray(schema.enum)) {
    const enumKinds = schema.enum.reduce<ValueKinds>(
      (acc, entry) => unionKinds(acc, kindsOfValue(entry)),
      NEVER_KINDS,
    )
    kinds = intersectKinds(kinds, enumKinds)
  }

  if (typeof schema.type === "string") {
    kinds = intersectKinds(kinds, kindsOfTypeName(schema.type))
  } else if (Array.isArray(schema.type)) {
    const typeKinds = schema.type.reduce<ValueKinds>(
      (acc, entry) => (typeof entry === "string" ? unionKinds(acc, kindsOfTypeName(entry)) : acc),
      NEVER_KINDS,
    )
    kinds = intersectKinds(kinds, typeKinds)
  }

  if (Array.isArray(schema.anyOf)) {
    const anyKinds = (schema.anyOf as JsonSchema[]).reduce<ValueKinds>(
      (acc, branch) => unionKinds(acc, analyzeSchema(branch, root, seen)),
      NEVER_KINDS,
    )
    kinds = intersectKinds(kinds, anyKinds)
  }

  if (Array.isArray(schema.oneOf)) {
    const oneKinds = (schema.oneOf as JsonSchema[]).reduce<ValueKinds>(
      (acc, branch) => unionKinds(acc, analyzeSchema(branch, root, seen)),
      NEVER_KINDS,
    )
    kinds = intersectKinds(kinds, oneKinds)
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf as JsonSchema[]) {
      kinds = intersectKinds(kinds, analyzeSchema(branch, root, seen))
    }
  }

  return kinds
}

function classifyPropertySchema(
  propSchema: JsonSchema,
  root: JsonSchemaObject,
  isRequired: boolean,
  owner: string,
  name: string,
): AttrFormat {
  const kinds = analyzeSchema(propSchema, root)
  if (!kinds.acceptsString && !kinds.acceptsNonString && !kinds.acceptsNull) {
    throw new Error(
      `<${owner}>.${name} accepts no XML value (${isRequired ? "never" : "undefined"})`,
    )
  }
  if (!kinds.acceptsString) return "json"
  if (!kinds.acceptsNonString) return "text"
  const label =
    isRecord(propSchema) && Object.keys(propSchema).length === 0
      ? "unknown"
      : JSON.stringify(propSchema)
  throw new Error(`<${owner}>.${name} has ambiguous XML type: ${label}`)
}

function isObjectJsonSchema(
  schema: JsonSchemaObject,
  root: JsonSchemaObject,
  seen: ReadonlySet<string> = new Set(),
): boolean {
  if (schema.type === "object" || isRecord(schema.properties)) return true
  if (typeof schema.$ref === "string" && !seen.has(schema.$ref)) {
    const target = resolveRef(root, schema.$ref)
    if (target !== undefined && isRecord(target)) {
      const nextSeen = new Set(seen)
      nextSeen.add(schema.$ref)
      if (isObjectJsonSchema(target, root, nextSeen)) return true
    }
  }
  if (Array.isArray(schema.allOf)) {
    return (schema.allOf as JsonSchema[]).some(
      (branch) => isRecord(branch) && isObjectJsonSchema(branch, root, seen),
    )
  }
  return false
}

function collectPropertySchemas(
  schema: JsonSchemaObject,
  root: JsonSchemaObject,
  name: string,
  props: JsonSchema[],
  seen: ReadonlySet<string> = new Set(),
): boolean {
  let required = Array.isArray(schema.required) && schema.required.includes(name)
  if (typeof schema.$ref === "string" && !seen.has(schema.$ref)) {
    const target = resolveRef(root, schema.$ref)
    if (target !== undefined && isRecord(target)) {
      const nextSeen = new Set(seen)
      nextSeen.add(schema.$ref)
      if (collectPropertySchemas(target, root, name, props, nextSeen)) required = true
    }
  }
  if (isRecord(schema.properties) && Object.hasOwn(schema.properties, name)) {
    const prop = schema.properties[name]
    if (typeof prop === "boolean" || isRecord(prop)) {
      props.push(prop)
    }
  }
  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf as JsonSchema[]) {
      if (!isRecord(branch)) continue
      if (collectPropertySchemas(branch, root, name, props, seen)) required = true
    }
  }
  return required
}

function propertyFromJsonSchema(
  schema: JsonSchemaObject,
  root: JsonSchemaObject,
  name: string,
): { readonly prop: JsonSchema; readonly required: boolean } | undefined {
  const props: JsonSchema[] = []
  const required = collectPropertySchemas(schema, root, name, props)
  if (props.length === 0) return undefined
  return { prop: props.length === 1 ? props[0]! : { allOf: props }, required }
}

export function compileAttrContracts(
  schema: Schema,
  attrSchemas: { readonly [type: string]: AttrSchema },
): AttrContracts {
  const contracts = new Map<NodeType | MarkType, AttrContract>()
  const types: (NodeType | MarkType)[] = [
    ...Object.values(schema.nodes).filter((node) => node !== schema.topNodeType),
    ...Object.values(schema.marks),
  ]

  for (const type of types) {
    const names = Object.keys(visibleSpecs(type))
    if (names.length === 0) continue

    const attrSchema = own(attrSchemas, type.name)
    if (attrSchema === undefined) {
      throw new Error(`missing attrSchema for <${type.name}> (${names.join(", ")})`)
    }
    if (typeof attrSchema?.["~standard"]?.validate !== "function") {
      throw new Error(`attrSchema for <${type.name}> must implement StandardSchemaV1`)
    }
    if (typeof attrSchema["~standard"].jsonSchema?.input !== "function") {
      throw new Error(`attrSchema for <${type.name}> must implement StandardJSONSchemaV1`)
    }

    const jsonSchema = attrSchema["~standard"].jsonSchema.input({ target: "draft-2020-12" })
    if (!isRecord(jsonSchema) || !isObjectJsonSchema(jsonSchema, jsonSchema)) {
      throw new Error(`attrSchema for <${type.name}> must be an object schema`)
    }

    const formats = new Map<string, AttrFormat>()
    for (const name of names) {
      const found = propertyFromJsonSchema(jsonSchema, jsonSchema, name)
      if (!found) {
        throw new Error(`Key "${name}" does not exist on attrSchema for <${type.name}>`)
      }
      formats.set(
        name,
        classifyPropertySchema(found.prop, jsonSchema, found.required, type.name, name),
      )
    }

    contracts.set(type, {
      formats,
      validate: attrSchema,
    })
  }

  return contracts
}

/** Attrs that differ from their default, encoded as verbatim text or JSON. */
export function attributesXml(attrs: Attrs, type: NodeType | MarkType): string {
  const specs = visibleSpecs(type)
  return Object.keys(attrs)
    .sort()
    .filter((name) => {
      if (!Object.hasOwn(specs, name)) return false
      const value = attrs[name]
      if (value === undefined) return false
      const spec = specs[name]!
      return !(Object.hasOwn(spec, "default") && deepEqual(spec.default, value))
    })
    .map((name) => {
      const value = attrs[name]
      return xmlAttribute(name, typeof value === "string" ? value : JSON.stringify(value))
    })
    .join("")
}

function parseAttributes(
  attributes: Iterable<{ name: string; value: string }>,
  type: NodeType | MarkType,
  contracts: AttrContracts,
): Record<string, unknown> {
  const input: Record<string, string> = Object.create(null)
  for (const { name, value } of attributes) {
    if (Object.hasOwn(input, name)) {
      throw new Refusal(`duplicate attribute "${name}" on <${type.name}>`)
    }
    input[name] = value
  }

  const specs = visibleSpecs(type)
  const formats = contracts.get(type)?.formats
  const out: Record<string, unknown> = {}

  for (const [name, value] of Object.entries(input)) {
    if (!Object.hasOwn(specs, name)) {
      throw new Refusal(`${type.name}: ${name} must be removed`)
    }
    if (formats?.get(name) === "json") {
      try {
        out[name] = JSON.parse(value)
      } catch {
        throw new Refusal(`${type.name}: ${name} must be a JSON string`)
      }
    } else {
      out[name] = value
    }
  }

  return out
}

function pathSegmentKey(segment: PropertyKey | StandardSchemaV1.PathSegment): string {
  const key = typeof segment === "object" && segment !== null ? segment.key : segment
  return String(key)
}

function formatIssue(issue: StandardSchemaV1.Issue, vendor: string): string {
  const path = issue.path
  if (!path || path.length === 0) return issue.message
  const prefix = path.map(pathSegmentKey).join(".")
  if (issue.message.startsWith(`${prefix} `) || issue.message.startsWith(`${prefix}:`)) {
    return issue.message
  }
  const isPredicate = "code" in issue && issue.code === "predicate"
  return vendor === "arktype" && !isPredicate
    ? `${prefix} ${issue.message}`
    : `${prefix}: ${issue.message}`
}

function validateAttrs(
  candidate: Record<string, unknown>,
  type: NodeType | MarkType,
  contract: AttrContract,
  onlyKeys?: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const standard = contract.validate["~standard"]
  const result = standard.validate(candidate)
  if (result instanceof Promise) {
    throw new Error("Standard Schema definitions must validate synchronously")
  }
  if (result.issues) {
    const issue = onlyKeys
      ? result.issues.find(
          ({ path }) => !path || path.length === 0 || onlyKeys.has(pathSegmentKey(path[0]!)),
        )
      : result.issues[0]
    if (!issue) return undefined
    throw new Refusal(`${type.name}: ${formatIssue(issue, standard.vendor)}`)
  }
  const value: unknown = result.value
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function readAttributes(
  attributes: Iterable<{ name: string; value: string }>,
  type: NodeType | MarkType,
  contracts: AttrContracts,
  base?: Attrs,
): Attrs {
  const parsed = parseAttributes(attributes, type, contracts)
  const contract = contracts.get(type)
  const keys = Object.keys(parsed)
  if (contract && (keys.length > 0 || base !== undefined)) {
    const candidate = { ...visibleDefaults(type), ...base, ...parsed }
    const validated = validateAttrs(
      candidate,
      type,
      contract,
      base === undefined ? new Set(keys) : undefined,
    )
    if (validated) {
      for (const key of keys) {
        if (Object.hasOwn(validated, key)) parsed[key] = validated[key]
      }
    }
  }
  refuseInvalidAttrs(type, parsed)
  return parsed
}

export function readCompleteAttrs(
  attributes: Iterable<{ name: string; value: string }>,
  type: NodeType | MarkType,
  contracts: AttrContracts,
  base: Attrs = {},
): Attrs {
  const complete = completeAttrs(type, { ...base, ...parseAttributes(attributes, type, contracts) })
  const contract = contracts.get(type)
  if (!contract) return complete
  const validated = validateAttrs(complete, type, contract)
  // Preserve attrs the schema omitted (such as block id) alongside schema-validated values.
  const merged = validated ? { ...complete, ...validated } : complete
  refuseInvalidAttrs(type, merged)
  return merged
}

export function readRewriteAttrs(
  attributes: Iterable<{ name: string; value: string }>,
  type: NodeType | MarkType,
  contracts: AttrContracts,
  currentAttrs: Attrs,
): Attrs {
  const visible = { ...visibleDefaults(type), ...parseAttributes(attributes, type, contracts) }
  const keys = Object.keys(visible)
  const contract = contracts.get(type)
  if (!contract || keys.every((key) => deepEqual(currentAttrs[key], visible[key]))) return visible
  const validated = validateAttrs({ ...currentAttrs, ...visible }, type, contract)
  const next = validated
    ? Object.fromEntries(
        keys.map((key) => [key, Object.hasOwn(validated, key) ? validated[key] : visible[key]]),
      )
    : visible
  refuseInvalidAttrs(type, next)
  return next
}
