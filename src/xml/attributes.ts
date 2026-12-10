import type { StandardJSONSchemaV1, StandardSchemaV1 } from "@standard-schema/spec"
import { fromJsonSchema, type ObjectType, ParseError, type Type, type as ark } from "arktype"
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
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return false
  const std = Reflect.get(value, "~standard")
  return (
    isRecord(std) &&
    std.version === 1 &&
    typeof std.validate === "function" &&
    isRecord(std.jsonSchema) &&
    typeof std.jsonSchema.input === "function"
  )
}

const ARRAY_TYPE = ark("unknown[]")
const OBJECT_TYPE = ark.object.as<Record<string, unknown>>()
const STRING_TYPE = ark.string
const TEXT_ATTR_TYPE = ark("string | null | undefined")
const NEVER_TYPE = ark.never
const UNKNOWN_TYPE = ark.unknown

function deriveFormat(prop: Type, owner: string, name: string): AttrFormat {
  if (prop.equals(NEVER_TYPE)) {
    throw new Error(`<${owner}>.${name} accepts no values`)
  }
  if (prop.equals(UNKNOWN_TYPE)) {
    throw new Error(`<${owner}>.${name} has no determinable type`)
  }
  if (!prop.overlaps(STRING_TYPE)) return "json"
  if (prop.extends(TEXT_ATTR_TYPE)) return "text"
  throw new Error(
    `<${owner}>.${name} mixes string and non-string types, so its XML format is ambiguous`,
  )
}

function branchPropType(
  branch: ObjectType<Record<string, unknown>>,
  name: string,
): Type | undefined {
  const declared = branch.props.find((prop) => prop.key === name)
  if (declared) return declared.value
  try {
    return branch.get(name)
  } catch (error) {
    if (error instanceof ParseError) return undefined
    throw error
  }
}

function resolvePropType(
  branches: readonly ObjectType<Record<string, unknown>>[],
  name: string,
): Type | undefined {
  let combined: Type | undefined
  for (const branch of branches) {
    const prop = branchPropType(branch, name)
    if (!prop) return undefined
    combined = combined ? combined.or(prop) : prop
  }
  return combined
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

    const parsed = fromJsonSchema(attrSchema)
    const objectType =
      !parsed.equals(NEVER_TYPE) && !parsed.extends(ARRAY_TYPE)
        ? parsed.ifExtends(OBJECT_TYPE)
        : undefined
    if (!objectType) {
      throw new Error(`attrSchema for <${type.name}> must produce an object schema`)
    }

    const branches: ObjectType<Record<string, unknown>>[] = []
    objectType.distribute((branch) => {
      const branchObj = branch.ifExtends(OBJECT_TYPE)
      if (branchObj) branches.push(branchObj)
    })

    const formats: Record<string, AttrFormat> = {}
    for (const name of names) {
      const prop = resolvePropType(branches, name)
      if (!prop) {
        throw new Error(`attrSchema for <${type.name}> is missing attribute "${name}"`)
      }
      formats[name] = deriveFormat(prop, type.name, name)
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
