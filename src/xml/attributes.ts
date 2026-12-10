import type { StandardJSONSchemaV1, StandardSchemaV1 } from "@standard-schema/spec"
import { type Attrs, type MarkType, NodeType, type Schema } from "prosemirror-model"

import {
  type AttrSpecs,
  attrSpecs,
  completeAttrs,
  deepEqual,
  own,
  refuseInvalidAttrs,
  refuseUnknownAttrs,
} from "../attrs"
import { Refusal } from "../refusal"
import { xmlAttribute } from "./escape"

export type AttrSchema = StandardSchemaV1 & StandardJSONSchemaV1
export type AttrFormat = "text" | "json"

export interface AttrContract {
  readonly schema: AttrSchema
  readonly formats: { readonly [attr: string]: AttrFormat }
}

export type AttrContracts = ReadonlyMap<NodeType | MarkType, AttrContract>

export const ID_ATTRIBUTE = "id"

/** A block's `id` in the XML is its ElementId, so a block attr named `id` is neither shown nor read. */
function visibleSpecs(type: NodeType | MarkType): AttrSpecs {
  const specs = attrSpecs(type)
  if (!(type instanceof NodeType) || type.isInline) return specs
  return Object.fromEntries(Object.entries(specs).filter(([name]) => name !== ID_ATTRIBUTE))
}

/** What an attribute left out of the XML means: its default. */
export function visibleDefaults(type: NodeType | MarkType): Record<string, unknown> {
  const specs = visibleSpecs(type)
  return Object.fromEntries(
    Object.entries(specs)
      .filter(([, spec]) => Object.hasOwn(spec, "default"))
      .map(([name, spec]) => [name, spec.default]),
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isAttrSchema(value: unknown): value is AttrSchema {
  if (!isRecord(value)) return false
  const std = value["~standard"]
  return (
    isRecord(std) &&
    std.version === 1 &&
    typeof std.validate === "function" &&
    isRecord(std.jsonSchema) &&
    typeof std.jsonSchema.input === "function"
  )
}

function jsonTypeOf(value: unknown): string {
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value
}

function resolvePointer(root: Record<string, unknown>, ref: string): unknown {
  if (ref === "#") return root
  if (!ref.startsWith("#/")) return undefined
  let current: unknown = root
  for (const segment of ref.slice(2).split("/")) {
    if (!isRecord(current)) return undefined
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~")
    if (!Object.hasOwn(current, key)) return undefined
    current = current[key]
  }
  return current
}

function collectTypes(
  schema: Record<string, unknown>,
  root: Record<string, unknown>,
  seen: Set<object> = new Set(),
): Set<string> | null {
  if (seen.has(schema)) return new Set()
  seen.add(schema)

  if (typeof schema.$ref === "string") {
    const target = resolvePointer(root, schema.$ref)
    if (!isRecord(target)) return null
    return collectTypes(target, root, seen)
  }

  if (Object.hasOwn(schema, "const")) {
    return new Set([jsonTypeOf(schema.const)])
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return new Set(schema.enum.map(jsonTypeOf))
  }

  const branches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined
  if (branches !== undefined) {
    if (branches.length === 0) return null
    const out = new Set<string>()
    for (const branch of branches) {
      if (!isRecord(branch)) return null
      const sub = collectTypes(branch, root, seen)
      if (sub === null) return null
      for (const t of sub) out.add(t)
    }
    return out.size > 0 ? out : null
  }

  if (typeof schema.type === "string") {
    return new Set([schema.type])
  }

  if (Array.isArray(schema.type) && schema.type.length > 0) {
    const out = new Set<string>()
    for (const t of schema.type) {
      if (typeof t !== "string") return null
      out.add(t)
    }
    return out
  }

  return null
}

function deriveFormat(
  prop: Record<string, unknown>,
  root: Record<string, unknown>,
  owner: string,
  name: string,
): AttrFormat {
  const types = collectTypes(prop, root)
  if (types === null || types.size === 0) {
    throw new Error(`<${owner}>.${name} JSON Schema has no determinable type`)
  }
  const nonNull = new Set([...types].filter((type) => type !== "null"))
  if (nonNull.has("string")) {
    if (nonNull.size > 1) {
      throw new Error(
        `<${owner}>.${name} mixes string and non-string types, so its XML format is ambiguous`,
      )
    }
    return "text"
  }
  return "json"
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
      throw new Error(`missing attrSchema for <${type.name}> (attributes: ${names.join(", ")})`)
    }
    if (!isAttrSchema(attrSchema)) {
      throw new Error(
        `attrSchema for <${type.name}> must implement StandardSchemaV1 and StandardJSONSchemaV1`,
      )
    }

    const jsonSchema = attrSchema["~standard"].jsonSchema.input({ target: "draft-2020-12" })
    const properties =
      isRecord(jsonSchema) && isRecord(jsonSchema.properties) ? jsonSchema.properties : undefined
    if (!properties) {
      throw new Error(
        `attrSchema for <${type.name}> must produce an object JSON Schema with properties`,
      )
    }

    const formats: Record<string, AttrFormat> = {}
    for (const name of names) {
      const prop = own(properties, name)
      if (!isRecord(prop)) {
        throw new Error(`attrSchema for <${type.name}> is missing attribute "${name}"`)
      }
      formats[name] = deriveFormat(prop, jsonSchema, type.name, name)
    }

    contracts.set(type, { schema: attrSchema, formats })
  }

  return contracts
}

function requireContract(contracts: AttrContracts, type: NodeType | MarkType): AttrContract {
  const contract = contracts.get(type)
  if (!contract) throw new Error(`missing attrSchema contract for <${type.name}>`)
  return contract
}

export function attributesXml(
  attrs: Attrs,
  type: NodeType | MarkType,
  contracts: AttrContracts,
): string {
  const specs = visibleSpecs(type)
  const keys = Object.keys(attrs)
    .sort()
    .filter((name) => {
      if (!Object.hasOwn(specs, name)) return false
      const value = attrs[name]
      if (value === undefined) return false
      const spec = specs[name]!
      return !(Object.hasOwn(spec, "default") && deepEqual(spec.default, value))
    })
  if (keys.length === 0) return ""

  const contract = requireContract(contracts, type)
  return keys
    .map((name) => {
      const value = attrs[name]
      if (contract.formats[name] === "json") {
        return xmlAttribute(name, JSON.stringify(value))
      }
      if (typeof value !== "string") {
        throw new Error(`<${type.name}>.${name} is not a string (${typeof value})`)
      }
      return xmlAttribute(name, value)
    })
    .join("")
}

function parseWrittenAttrs(
  attributes: Iterable<{ name: string; value: string }>,
  type: NodeType | MarkType,
  contracts: AttrContracts,
): { parsed: Record<string, unknown>; written: Map<string, string> } {
  const specs = visibleSpecs(type)
  const parsed: Record<string, unknown> = {}
  const written = new Map<string, string>()
  let contract: AttrContract | undefined

  for (const { name, value } of attributes) {
    refuseUnknownAttrs(type, [name], specs)
    contract ??= requireContract(contracts, type)
    written.set(name, value)
    if (contract.formats[name] === "json") {
      try {
        parsed[name] = JSON.parse(value)
      } catch {
        throw new Refusal(`${type.name} ${name} must be valid JSON, not ${JSON.stringify(value)}`)
      }
    } else {
      parsed[name] = value
    }
  }

  return { parsed, written }
}

function issuePath(
  path: readonly (PropertyKey | StandardSchemaV1.PathSegment)[] | undefined,
): PropertyKey[] {
  if (!path) return []
  return path.map((segment) =>
    typeof segment === "object" && segment !== null ? segment.key : segment,
  )
}

function validateWithContract(
  contract: AttrContract,
  candidate: Record<string, unknown>,
  type: NodeType | MarkType,
  written: ReadonlyMap<string, string>,
  writtenKeysOnly: boolean,
): Record<string, unknown> | undefined {
  const result = contract.schema["~standard"].validate(candidate)
  if (result instanceof Promise) {
    throw new Error(
      `attrSchema for <${type.name}> returned a Promise; async validation is not supported`,
    )
  }
  if (result.issues) {
    const issue = writtenKeysOnly
      ? result.issues.find((entry) => {
          const path = issuePath(entry.path)
          return path.length === 0 || (typeof path[0] === "string" && written.has(path[0]))
        })
      : result.issues[0]
    if (!issue) return undefined

    const path = issuePath(issue.path)
    if (path.length === 1 && typeof path[0] === "string" && written.has(path[0])) {
      throw new Refusal(
        `${type.name} ${path[0]} can't be ${JSON.stringify(written.get(path[0]))}: ${issue.message}`,
      )
    }
    if (path.length > 0) {
      throw new Refusal(`${type.name} ${path.map(String).join(".")} is invalid: ${issue.message}`)
    }
    throw new Refusal(`${type.name} is invalid: ${issue.message}`)
  }
  return isRecord(result.value) ? result.value : undefined
}

export function readAttributes(
  attributes: Iterable<{ name: string; value: string }>,
  type: NodeType | MarkType,
  contracts: AttrContracts,
  base?: Attrs,
): Attrs {
  const { parsed, written } = parseWrittenAttrs(attributes, type, contracts)
  const contract = contracts.get(type)
  if (contract && (written.size > 0 || base !== undefined)) {
    const candidate = { ...visibleDefaults(type), ...base, ...parsed }
    const validated = validateWithContract(contract, candidate, type, written, base === undefined)
    if (validated) {
      for (const key of written.keys()) {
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
  const { parsed, written } = parseWrittenAttrs(attributes, type, contracts)
  const complete = completeAttrs(type, { ...base, ...parsed })
  const contract = contracts.get(type)
  if (!contract) return complete
  const validated = validateWithContract(contract, complete, type, written, false)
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
  const { parsed, written } = parseWrittenAttrs(attributes, type, contracts)
  const visible = { ...visibleDefaults(type), ...parsed }
  const visibleKeys = Object.keys(visible)
  if (visibleKeys.length === 0) return visible

  const contract = contracts.get(type)
  const changed =
    written.size > 0 || visibleKeys.some((key) => !deepEqual(currentAttrs[key], visible[key]))
  if (!contract || !changed) return visible

  const full = { ...currentAttrs, ...visible }
  const validated = validateWithContract(contract, full, type, written, false)
  const merged = validated ? { ...full, ...validated } : full
  const result = Object.fromEntries(visibleKeys.map((key) => [key, merged[key]]))
  refuseInvalidAttrs(type, result)
  return result
}
