import { existsSync, readFileSync, writeFileSync } from "fs";
import path, { dirname } from "path";
import { createGenerator } from "ts-json-schema-generator";
import { fileURLToPath } from "url";

const rootDir = dirname(fileURLToPath(import.meta.url));
const agentDir = path.join(rootDir, "..");
const docsSchemaDir = path.join(agentDir, "..", "..", "docs", "schema");
const docsConfigOutPath = path.join(docsSchemaDir, "frooky-config.schema.json");
const packageConfigOutPath = path.join(agentDir, "..", "frooky-config.schema.json");
const docsOutputNdjsonOutPath = path.join(docsSchemaDir, "frooky-output-ndjson.schema.json");
const docsOutputJsonOutPath = path.join(docsSchemaDir, "frooky-output-json.schema.json");

type JsonSchemaNode = {
  $schema?: string;
  $ref?: string;
  type?: string | string[];
  const?: string;
  enum?: string[];
  description?: string;
  definitions?: Record<string, JsonSchemaNode>;
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode | JsonSchemaNode[];
  anyOf?: JsonSchemaNode[];
  oneOf?: object[];
  not?: object;
  required?: string[];
  additionalProperties?: boolean | JsonSchemaNode;
};

type GeneratedSchema = JsonSchemaNode & {
  definitions: Record<string, JsonSchemaNode>;
};

const REF_PREFIX = "#/definitions/";

// Editors show the names in completions, where those of generic types would be percent-encoded, e.g. `NotCondition%3CArgFilterCondition%3E`.
function withPlainNames(schema: GeneratedSchema): GeneratedSchema {
  const plainName = (name: string) => name.replace(/\W+/g, "_").replace(/_$/, "");
  const definitions = Object.fromEntries(Object.entries(schema.definitions).map(([name, node]) => [plainName(name), node]));
  if (Object.keys(definitions).length !== Object.keys(schema.definitions).length) throw new Error("Two definitions have the same plain name");
  return JSON.parse(JSON.stringify({ ...schema, definitions }), (key, value) =>
    key === "$ref" ? REF_PREFIX + plainName(decodeURIComponent(value.slice(REF_PREFIX.length))) : value,
  );
}

// Draft 7 ignores the keywords next to a `$ref`, so a definition that adds a constraint to another one needs a copy of it.
const ANNOTATIONS = ["$ref", "description"];

function childrenOf({ properties, items, anyOf }: JsonSchemaNode): JsonSchemaNode[] {
  return [...Object.values(properties ?? {}), ...[items ?? []].flat(), ...(anyOf ?? [])];
}

function visitNodes(node: JsonSchemaNode, visit: (node: JsonSchemaNode) => void) {
  visit(node);
  childrenOf(node).forEach((child) => visitNodes(child, visit));
}

// Reject unknown properties while leaving open maps (e.g. the constants of `decoder: { constant: ... }`, which have no `properties`) intact.
function rejectUnknownProperties(node: JsonSchemaNode) {
  if (node.properties) node.additionalProperties = false;
}

function buildSchema(sourceFile: string, rootType: string): GeneratedSchema {
  const generator = createGenerator({
    path: path.join(agentDir, "src", "shared", sourceFile),
    tsconfig: path.join(agentDir, "tsconfig.json"),
    expose: "all",
    topRef: false,
    jsDoc: "extended",
    skipTypeCheck: true,
  });
  const schema = withPlainNames(generator.createSchema(rootType) as unknown as GeneratedSchema);
  const { definitions } = schema;

  const resolveRef = (node: JsonSchemaNode): JsonSchemaNode =>
    node.$ref === undefined ? node : resolveRef(definitions[node.$ref.slice(REF_PREFIX.length)]);

  const inlineConstrainedRefs = (node: JsonSchemaNode) => {
    if (node.$ref === undefined || Object.keys(node).every((keyword) => ANNOTATIONS.includes(keyword))) return;
    const { $ref, ...constraints } = node;
    delete node.$ref;
    Object.assign(node, resolveRef({ $ref }), constraints);
  };

  // Collapse nested `anyOf` unions of string literals/enums (e.g. `NativeDecoderName`) into a single `enum`.
  const collectStringEnumValues = (reference: JsonSchemaNode, out: Set<string>): boolean => {
    const node = resolveRef(reference);
    if (node.type === "string" && node.const !== undefined) {
      out.add(node.const);
      return true;
    }
    if (node.type === "string" && node.enum !== undefined) {
      node.enum.forEach((value) => out.add(value));
      return true;
    }
    if (node.anyOf && !node.properties && node.items === undefined) {
      return node.anyOf.every((branch) => collectStringEnumValues(branch, out));
    }
    return false;
  };

  const flattenStringEnums = (node: JsonSchemaNode) => {
    const names = new Set<string>();
    if (!node.anyOf || !collectStringEnumValues(node, names)) return;
    const { description } = node;
    delete node.anyOf;
    delete node.description;
    Object.assign(node, { type: "string", enum: [...names] }, description && { description });
  };

  for (const visit of [inlineConstrainedRefs, flattenStringEnums, rejectUnknownProperties]) {
    [schema, ...Object.values(definitions)].forEach((root) => visitNodes(root, visit));
  }
  return schema;
}

// What depends on the platform of the file: the one in `metadata`, or that of its collections. A collection with `module` fits both.
const JAVA_KEYS = ["javaClass"];
const IOS_KEYS = ["objcClass", "swiftType"];
const hasOneOf = (keys: string[]) => ({ type: "object", anyOf: keys.map((key) => ({ required: [key] })) });
const isWrittenFor = (platform: string) => ({
  required: ["metadata"],
  properties: { metadata: { required: ["platform"], properties: { platform: { const: platform } } } },
});
const contains = (keys: string[]) => ({ properties: { hookCollections: { contains: hasOneOf(keys) } } });
const everyCollection = (constraint: object) => ({ properties: { hookCollections: { items: constraint } } });
const withoutAndroidSettings = { not: hasOneOf(["javaStackTrace", "installEarly"]) };

// oxlint-disable-next-line unicorn/no-thenable -- A keyword of JSON schema, not a promise.
const rule = (condition: object, constraint: object) => ({ if: condition, then: everyCollection(constraint) });

const platformRules = [
  rule(isWrittenFor("Android"), { not: hasOneOf(IOS_KEYS) }),
  rule(isWrittenFor("iOS"), { not: hasOneOf(JAVA_KEYS) }),
  rule(contains(JAVA_KEYS), { not: hasOneOf(IOS_KEYS) }),
  // A hook is an object with `settings`, or an array with its name and its settings.
  rule(
    { anyOf: [isWrittenFor("iOS"), contains(IOS_KEYS)] },
    {
      properties: {
        settings: withoutAndroidSettings,
        hooks: { items: { properties: { settings: withoutAndroidSettings }, items: withoutAndroidSettings } },
      },
    },
  ),
];

function buildOutputSchema(): GeneratedSchema {
  const schema = buildSchema("output/frookyOutput.ts", "OutputRecord");
  const { definitions } = schema;
  if (definitions.JsonValue) {
    definitions.JsonValue = {
      ...(definitions.JsonValue.description && { description: definitions.JsonValue.description }),
      type: ["string", "number", "boolean", "null", "array", "object"],
      items: { $ref: "#/definitions/JsonValue" },
      additionalProperties: { $ref: "#/definitions/JsonValue" },
    };
  }
  for (const name of ["JavaCallRecord", "NativeCallRecord", "ObjcCallRecord", "SwiftCallRecord"]) {
    if (definitions[name]) definitions[name].not = { required: ["returnValue", "exception"] };
  }
  for (const name of ["NativeCallRecord", "NativeHookRecord", "NativeHookSummary"]) {
    if (definitions[name]) definitions[name].oneOf = [{ required: ["symbol"] }, { required: ["offset"] }];
  }
  return schema;
}

const outputSchema = buildOutputSchema();
const configSchemaText = JSON.stringify({ ...buildSchema("input/frookyConfig.ts", "InputFrookyConfig"), allOf: platformRules }, null, 2) + "\n";
const outputSchemaText = JSON.stringify(outputSchema, null, 2) + "\n";
const outputJsonSchemaText =
  JSON.stringify(
    {
      $schema: outputSchema.$schema,
      description:
        "frooky output in JSON array format (`--format json`). Does not cover `--minimal` output, which omits session records and record metadata.",
      type: "array",
      items: { anyOf: outputSchema.anyOf },
      definitions: outputSchema.definitions,
    },
    null,
    2,
  ) + "\n";

const outputs: [string, string][] = [
  [docsConfigOutPath, configSchemaText],
  [packageConfigOutPath, configSchemaText],
  [docsOutputNdjsonOutPath, outputSchemaText],
  [docsOutputJsonOutPath, outputJsonSchemaText],
];

if (process.argv.includes("--check")) {
  const outdated = outputs
    .map(([outPath, expected]) => (!existsSync(outPath) || readFileSync(outPath, "utf8") !== expected ? outPath : null))
    .filter(Boolean);
  outdated.forEach((outPath) => console.error(`Out of date: ${outPath}`));
  if (outdated.length > 0) console.error("Run `npm run build:jsonSchema` in frooky/agent. The schemas belong to the same commit as the types.");
  process.exit(outdated.length > 0 ? 1 : 0);
}
for (const [outPath, content] of outputs) {
  writeFileSync(outPath, content);
  console.log(`Wrote JSON schema to ${outPath}`);
}
