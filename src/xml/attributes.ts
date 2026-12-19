import type { StandardJSONSchemaV1, StandardSchemaV1 } from "@standard-schema/spec"
import { lineOf } from "arktype"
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

type DecodeMode = "string" | "json"

interface AttrContract {
  readonly fields: ReadonlyMap<string, DecodeMode>
  readonly validate: StandardSchemaV1["~standard"]["validate"]
  readonly vendor: string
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

type JsonSchemaNode = boolean | Record<string, unknown>

function isJsonSchemaObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function resolveRef(root: Record<string, unknown>, ref: string): JsonSchemaNode | undefined {
  if (!ref.startsWith("#/")) return undefined
  let cur: unknown = root
  for (const segment of ref.slice(2).split("/")) {
    const key = segment.replace(/~1/g, "/").replace(/~0/g, "~")
    if (!isJsonSchemaObject(cur) || !Object.hasOwn(cur, key)) return undefined
    cur = cur[key]
  }
  return typeof cur === "boolean" || isJsonSchemaObject(cur) ? cur : undefined
}

function isObjectRootSchema(
  root: Record<string, unknown>,
  node: JsonSchemaNode,
  seen = new Set<JsonSchemaNode>(),
): boolean {
  if (typeof node === "boolean") return false
  if (seen.has(node)) return true
  seen.add(node)
  if (node.type === "object") return true
  if (node.type !== undefined) return false
  if (
    isJsonSchemaObject(node.properties) ||
    node.additionalProperties !== undefined ||
    isJsonSchemaObject(node.patternProperties)
  ) {
    return true
  }
  if (typeof node.$ref === "string") {
    const target = resolveRef(root, node.$ref)
    return target !== undefined && isObjectRootSchema(root, target, seen)
  }
  if (Array.isArray(node.anyOf) && node.anyOf.length > 0) {
    return node.anyOf.every(
      (b) => (typeof b === "boolean" || isJsonSchemaObject(b)) && isObjectRootSchema(root, b, seen),
    )
  }
  if (Array.isArray(node.oneOf) && node.oneOf.length > 0) {
    return node.oneOf.every(
      (b) => (typeof b === "boolean" || isJsonSchemaObject(b)) && isObjectRootSchema(root, b, seen),
    )
  }
  if (Array.isArray(node.allOf) && node.allOf.length > 0) {
    return node.allOf.some(
      (b) => (typeof b === "boolean" || isJsonSchemaObject(b)) && isObjectRootSchema(root, b, seen),
    )
  }
  return false
}

interface PropertyLookup {
  readonly schema: JsonSchemaNode
  readonly required: boolean
}

function combineAllOf(schemas: JsonSchemaNode[]): JsonSchemaNode {
  return schemas.length === 1 ? schemas[0]! : { allOf: schemas }
}

function lookupProperty(
  root: Record<string, unknown>,
  node: JsonSchemaNode,
  name: string,
  seen = new Set<JsonSchemaNode>(),
): PropertyLookup | undefined {
  if (typeof node === "boolean" || seen.has(node)) return undefined
  seen.add(node)

  const parts: JsonSchemaNode[] = []
  let required = Array.isArray(node.required) && node.required.includes(name)

  if (typeof node.$ref === "string") {
    const target = resolveRef(root, node.$ref)
    const hit = target !== undefined ? lookupProperty(root, target, name, new Set(seen)) : undefined
    if (hit) {
      parts.push(hit.schema)
      required ||= hit.required
    }
  }

  if (isJsonSchemaObject(node.properties) && Object.hasOwn(node.properties, name)) {
    const prop = node.properties[name]
    if (typeof prop === "boolean" || isJsonSchemaObject(prop)) parts.push(prop)
  } else if (isJsonSchemaObject(node.patternProperties)) {
    for (const [pattern, schema] of Object.entries(node.patternProperties)) {
      if (
        new RegExp(pattern).test(name) &&
        (typeof schema === "boolean" || isJsonSchemaObject(schema))
      ) {
        parts.push(schema)
      }
    }
  } else if (typeof node.additionalProperties === "boolean") {
    if (node.additionalProperties) parts.push(true)
  } else if (isJsonSchemaObject(node.additionalProperties)) {
    parts.push(node.additionalProperties)
  }

  if (Array.isArray(node.allOf)) {
    for (const branch of node.allOf as JsonSchemaNode[]) {
      const hit = lookupProperty(root, branch, name, new Set(seen))
      if (hit) {
        parts.push(hit.schema)
        required ||= hit.required
      } else if (
        isJsonSchemaObject(branch) &&
        Array.isArray(branch.required) &&
        branch.required.includes(name)
      ) {
        required = true
      }
    }
  }

  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = node[key]
    if (!Array.isArray(branches) || branches.length === 0) continue
    const found: PropertyLookup[] = []
    for (const branch of branches as JsonSchemaNode[]) {
      const hit = lookupProperty(root, branch, name, new Set(seen))
      if (hit) found.push(hit)
    }
    if (found.length > 0) {
      parts.push(found.length === 1 ? found[0]!.schema : { anyOf: found.map((h) => h.schema) })
      if (found.length === branches.length && found.every((h) => h.required)) required = true
    }
  }

  if (parts.length === 0) return undefined
  return { schema: combineAllOf(parts), required }
}

interface ValueDomain {
  string: boolean
  nonString: boolean
  null: boolean
}

function emptyDomain(): ValueDomain {
  return { string: false, nonString: false, null: false }
}

function fullDomain(): ValueDomain {
  return { string: true, nonString: true, null: true }
}

function unionDomain(a: ValueDomain, b: ValueDomain): ValueDomain {
  return {
    string: a.string || b.string,
    nonString: a.nonString || b.nonString,
    null: a.null || b.null,
  }
}

function intersectDomain(a: ValueDomain, b: ValueDomain): ValueDomain {
  return {
    string: a.string && b.string,
    nonString: a.nonString && b.nonString,
    null: a.null && b.null,
  }
}

function domainOfValue(value: unknown): ValueDomain {
  if (typeof value === "string") return { string: true, nonString: false, null: false }
  if (value === null) return { string: false, nonString: false, null: true }
  return { string: false, nonString: true, null: false }
}

function domainOfTypeKeyword(typeName: unknown): ValueDomain {
  if (typeName === "string") return { string: true, nonString: false, null: false }
  if (typeName === "null") return { string: false, nonString: false, null: true }
  if (
    typeName === "number" ||
    typeName === "integer" ||
    typeName === "boolean" ||
    typeName === "object" ||
    typeName === "array"
  ) {
    return { string: false, nonString: true, null: false }
  }
  return fullDomain()
}

function isEmptySchemaObject(node: Record<string, unknown>): boolean {
  return Object.keys(node).every(
    (k) => k === "$schema" || k === "description" || k === "title" || k === "default",
  )
}

function valueDomain(
  root: Record<string, unknown>,
  node: JsonSchemaNode,
  seen = new Set<JsonSchemaNode>(),
): ValueDomain {
  if (node === false) return emptyDomain()
  if (node === true) return fullDomain()
  if (seen.has(node)) return fullDomain()
  seen.add(node)

  if (typeof node.$ref === "string") {
    const target = resolveRef(root, node.$ref)
    return target !== undefined ? valueDomain(root, target, seen) : fullDomain()
  }

  let domain = fullDomain()
  if (node.not !== undefined) {
    if (node.not === true || (isJsonSchemaObject(node.not) && isEmptySchemaObject(node.not))) {
      return emptyDomain()
    }
  }
  if (Object.hasOwn(node, "const")) {
    domain = intersectDomain(domain, domainOfValue(node.const))
  }
  if (Array.isArray(node.enum)) {
    let enumDomain = emptyDomain()
    for (const item of node.enum) enumDomain = unionDomain(enumDomain, domainOfValue(item))
    domain = intersectDomain(domain, enumDomain)
  }
  if (typeof node.type === "string") {
    domain = intersectDomain(domain, domainOfTypeKeyword(node.type))
  } else if (Array.isArray(node.type)) {
    let typeDomain = emptyDomain()
    for (const item of node.type) typeDomain = unionDomain(typeDomain, domainOfTypeKeyword(item))
    domain = intersectDomain(domain, typeDomain)
  }
  if (Array.isArray(node.anyOf)) {
    let union = emptyDomain()
    for (const branch of node.anyOf as JsonSchemaNode[]) {
      union = unionDomain(union, valueDomain(root, branch, new Set(seen)))
    }
    domain = intersectDomain(domain, union)
  }
  if (Array.isArray(node.oneOf)) {
    let union = emptyDomain()
    for (const branch of node.oneOf as JsonSchemaNode[]) {
      union = unionDomain(union, valueDomain(root, branch, new Set(seen)))
    }
    domain = intersectDomain(domain, union)
  }
  if (Array.isArray(node.allOf)) {
    for (const branch of node.allOf as JsonSchemaNode[]) {
      domain = intersectDomain(domain, valueDomain(root, branch, new Set(seen)))
    }
  }
  return domain
}

function classifyXmlAttribute(
  root: Record<string, unknown>,
  lookup: PropertyLookup,
  owner: string,
  name: string,
): DecodeMode {
  const domain = valueDomain(root, lookup.schema)
  if (!domain.string && !domain.nonString && !domain.null) {
    const label = lookup.required ? "never" : "undefined"
    throw new Error(`<${owner}>.${name} accepts no XML value (${label})`)
  }
  if (!domain.string) return "json"
  if (!domain.nonString) return "string"
  const desc =
    isJsonSchemaObject(lookup.schema) && isEmptySchemaObject(lookup.schema)
      ? "unknown"
      : JSON.stringify(lookup.schema)
  throw new Error(`<${owner}>.${name} has ambiguous XML type: ${desc}`)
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
    const standard = attrSchema?.["~standard"]
    if (typeof standard?.validate !== "function") {
      throw new Error(`attrSchema for <${type.name}> must implement StandardSchemaV1`)
    }
    const jsonSchema = standard.jsonSchema?.input({ target: "draft-2020-12" })
    if (!isJsonSchemaObject(jsonSchema) || !isObjectRootSchema(jsonSchema, jsonSchema)) {
      throw new Error(`attrSchema for <${type.name}> must be an object schema`)
    }

    const fields = new Map<string, DecodeMode>()
    for (const name of names) {
      const prop = lookupProperty(jsonSchema, jsonSchema, name)
      if (!prop) throw new Error(`Key "${name}" does not exist`)
      fields.set(name, classifyXmlAttribute(jsonSchema, prop, type.name, name))
    }

    contracts.set(type, { fields, validate: standard.validate, vendor: standard.vendor })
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

  const fields = contracts.get(type)?.fields
  const visible = fields ? undefined : visibleSpecs(type)
  const parsed: Record<string, unknown> = {}

  for (const [name, value] of Object.entries(input)) {
    const mode: DecodeMode | undefined = fields
      ? fields.get(name)
      : Object.hasOwn(visible!, name)
        ? "string"
        : undefined
    if (!mode) {
      throw new Refusal(`${type.name}: ${name} must be removed`)
    }
    if (mode === "json") {
      try {
        parsed[name] = JSON.parse(value)
      } catch {
        throw new Refusal(`${type.name}: ${name} must be a JSON string`)
      }
    } else {
      parsed[name] = value
    }
  }

  return parsed
}

function issuePathKeys(
  path: readonly (PropertyKey | StandardSchemaV1.PathSegment)[] | undefined,
): PropertyKey[] {
  if (!path) return []
  return path.map((segment) =>
    typeof segment === "object" && segment !== null ? segment.key : segment,
  )
}

function formatIssue(issue: StandardSchemaV1.Issue, vendor: string): string {
  if (vendor === "arktype") return lineOf(issue as Parameters<typeof lineOf>[0])
  const keys = issuePathKeys(issue.path)
  if (keys.length === 0) return issue.message
  const prefix = keys.map(String).join(".")
  if (issue.message.startsWith(prefix)) return issue.message
  return `${prefix}: ${issue.message}`
}

function validateAttrs(
  candidate: Record<string, unknown>,
  type: NodeType | MarkType,
  contract: AttrContract,
  onlyKeys?: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const result = contract.validate(candidate)
  if (result instanceof Promise) {
    throw new Error("Standard Schema definitions must validate synchronously")
  }
  if (result.issues) {
    const issue = onlyKeys
      ? result.issues.find((entry) => {
          const keys = issuePathKeys(entry.path)
          return keys.length === 0 || onlyKeys.has(String(keys[0]))
        })
      : result.issues[0]
    if (!issue) return undefined
    throw new Refusal(`${type.name}: ${formatIssue(issue, contract.vendor)}`)
  }
  const value = result.value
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
