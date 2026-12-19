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

const STRING = 1
const NULL = 2
const OTHER = 4
const ALL = STRING | NULL | OTHER

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function resolveRef(root: unknown, ref: string): unknown {
  if (!ref.startsWith("#")) return undefined
  let current: unknown = root
  for (const part of ref.slice(1).split("/").filter(Boolean)) {
    if (!isRecord(current)) return undefined
    current = current[part.replace(/~1/g, "/").replace(/~0/g, "~")]
  }
  return current
}

function isObjectSchema(root: unknown, schema: unknown, seen: Set<string>): boolean {
  if (!isRecord(schema)) return false
  if (schema.type !== undefined) {
    const typeIsObject = Array.isArray(schema.type)
      ? schema.type.length > 0 && schema.type.every((t) => t === "object")
      : schema.type === "object"
    if (!typeIsObject) return false
    if (typeof schema.$ref !== "string") return true
  }
  if (typeof schema.$ref === "string") {
    if (seen.has(schema.$ref)) return false
    seen.add(schema.$ref)
    return isObjectSchema(root, resolveRef(root, schema.$ref), seen)
  }
  if (Array.isArray(schema.allOf)) {
    return schema.allOf.some((branch) => isObjectSchema(root, branch, new Set(seen)))
  }
  return "properties" in schema || "additionalProperties" in schema
}

function isRequiredKey(root: unknown, schema: unknown, key: string, seen: Set<string>): boolean {
  if (!isRecord(schema)) return false
  if (Array.isArray(schema.required) && schema.required.includes(key)) return true
  if (typeof schema.$ref === "string" && !seen.has(schema.$ref)) {
    seen.add(schema.$ref)
    if (isRequiredKey(root, resolveRef(root, schema.$ref), key, seen)) return true
  }
  if (Array.isArray(schema.allOf)) {
    return schema.allOf.some((branch) => isRequiredKey(root, branch, key, new Set(seen)))
  }
  return false
}

function propertySchemas(
  root: unknown,
  schema: unknown,
  key: string,
  seen: Set<string>,
): unknown[] {
  if (!isRecord(schema)) return []
  const found: unknown[] = []
  if (typeof schema.$ref === "string" && !seen.has(schema.$ref)) {
    seen.add(schema.$ref)
    found.push(...propertySchemas(root, resolveRef(root, schema.$ref), key, seen))
  }
  if (isRecord(schema.properties) && Object.hasOwn(schema.properties, key)) {
    found.push(schema.properties[key])
  }
  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      found.push(...propertySchemas(root, branch, key, new Set(seen)))
    }
  }
  if (
    found.length === 0 &&
    schema.additionalProperties !== undefined &&
    schema.additionalProperties !== false
  ) {
    found.push(schema.additionalProperties)
  }
  return found
}

function typeMask(value: unknown): number {
  if (typeof value === "string") {
    return value === "string" ? STRING : value === "null" ? NULL : OTHER
  }
  if (Array.isArray(value)) return value.reduce((acc, t) => acc | typeMask(t), 0)
  return ALL
}

function literalMask(value: unknown): number {
  return typeof value === "string" ? STRING : value === null ? NULL : OTHER
}

function classifyAttr(root: unknown, schema: unknown, seen: Set<string>): number {
  if (schema === false) return 0
  if (!isRecord(schema)) return ALL
  if (schema.not === true || (isRecord(schema.not) && Object.keys(schema.not).length === 0)) {
    return 0
  }

  let mask = ALL
  if (typeof schema.$ref === "string") {
    if (seen.has(schema.$ref)) return 0
    const next = new Set(seen)
    next.add(schema.$ref)
    mask &= classifyAttr(root, resolveRef(root, schema.$ref), next)
  }
  if (schema.type !== undefined) mask &= typeMask(schema.type)
  if ("const" in schema) mask &= literalMask(schema.const)
  if (Array.isArray(schema.enum)) mask &= schema.enum.reduce((acc, v) => acc | literalMask(v), 0)
  if (
    "properties" in schema ||
    "additionalProperties" in schema ||
    "items" in schema ||
    "prefixItems" in schema
  ) {
    mask &= OTHER
  }
  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) mask &= classifyAttr(root, branch, seen)
  }
  for (const union of [schema.anyOf, schema.oneOf]) {
    if (Array.isArray(union)) {
      mask &= union.reduce((acc, branch) => acc | classifyAttr(root, branch, seen), 0)
    }
  }
  return mask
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
    if (typeof standard.jsonSchema?.input !== "function") {
      throw new Error(`attrSchema for <${type.name}> must implement StandardJSONSchemaV1`)
    }

    const root = standard.jsonSchema.input({ target: "draft-2020-12" })
    if (!isObjectSchema(root, root, new Set())) {
      throw new Error(`attrSchema for <${type.name}> must be an object schema`)
    }

    const fields = new Map<string, DecodeMode>()
    for (const name of names) {
      const props = propertySchemas(root, root, name, new Set())
      if (props.length === 0) {
        throw new Error(`Key "${name}" does not exist on attrSchema for <${type.name}>`)
      }
      const mask = props.reduce<number>(
        (acc, prop) => acc & classifyAttr(root, prop, new Set()),
        ALL,
      )
      if (mask === 0) {
        const required = isRequiredKey(root, root, name, new Set())
        throw new Error(
          `<${type.name}>.${name} accepts no XML value (${required ? "never" : "undefined"})`,
        )
      }
      if ((mask & STRING) !== 0 && (mask & OTHER) !== 0) {
        const detail = props.every((p) => isRecord(p) && Object.keys(p).length === 0)
          ? "unknown"
          : JSON.stringify(props.length === 1 ? props[0] : props)
        throw new Error(`<${type.name}>.${name} has ambiguous XML type: ${detail}`)
      }
      fields.set(name, (mask & STRING) !== 0 ? "string" : "json")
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
  const parsed: Record<string, unknown> = {}

  for (const [name, value] of Object.entries(input)) {
    const mode = fields?.get(name)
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
