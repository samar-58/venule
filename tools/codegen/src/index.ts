import type { ModuleOperation, ModuleSchema } from "../../../runtime/bridge/src/index.ts";

export interface GeneratedArtifacts {
  readonly blood: string;
  readonly header: string;
  readonly swift: string;
  readonly kotlin: string;
  readonly fake: string;
}

function snakeCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .toLowerCase();
}

function guardName(value: string): string {
  return `BLOOD_MOBILE_${snakeCase(value).toUpperCase()}_H`;
}

function operationErrors(operation: ModuleOperation): string {
  return operation.errors.length === 0 ? "" : ` fails { ${operation.errors.join(", ")} }`;
}

function generateBlood(schema: ModuleSchema): string {
  const namespace = `blood_mobile.modules.${snakeCase(schema.name)}`;
  const operations = schema.operations
    .map(
      (operation) =>
        `    fn ${operation.name}(request: ${operation.request}) -> ${operation.response}${operationErrors(operation)};`,
    )
    .join("\n");

  return [
    `namespace ${namespace}`,
    "",
    `service ${schema.name} {`,
    operations,
    "}",
    "",
  ].join("\n");
}

function generateHeader(schema: ModuleSchema): string {
  const prefix = `blood_mobile_${snakeCase(schema.name)}`;
  const declarations = schema.operations
    .map(
      (operation) =>
        `uint64_t ${prefix}_${snakeCase(operation.name)}(uint64_t request_id, uint64_t request_handle);`,
    )
    .join("\n");

  return [
    `#ifndef ${guardName(schema.name)}`,
    `#define ${guardName(schema.name)}`,
    "",
    "#include <stdint.h>",
    "",
    "/* request_handle is opaque and owned by the Blood runtime */",
    declarations,
    "",
    `#endif /* ${guardName(schema.name)} */`,
    "",
  ].join("\n");
}

function generateSwift(schema: ModuleSchema): string {
  const functions = schema.operations
    .map(
      (operation) =>
        `    public static func ${operation.name}(requestID: UInt64, requestHandle: UInt64) -> UInt64 {\n        blood_mobile_${snakeCase(schema.name)}_${snakeCase(operation.name)}(requestID, requestHandle)\n    }`,
    )
    .join("\n\n");

  const stubs = schema.operations
    .map(
      (operation) =>
        `    @_silgen_name(\"blood_mobile_${snakeCase(schema.name)}_${snakeCase(operation.name)}\")\n    private static func blood_mobile_${snakeCase(schema.name)}_${snakeCase(operation.name)}(_ requestID: UInt64, _ requestHandle: UInt64) -> UInt64`,
    )
    .join("\n\n");

  return [
    `public enum Blood${schema.name} {`,
    functions,
    "",
    stubs,
    "}",
    "",
  ].join("\n");
}

function generateKotlin(schema: ModuleSchema): string {
  const functions = schema.operations
    .map(
      (operation) =>
        `    fun ${operation.name}(requestId: Long, requestHandle: Long): Long =\n        blood_mobile_${snakeCase(schema.name)}_${snakeCase(operation.name)}(requestId, requestHandle)`,
    )
    .join("\n\n");

  const stubs = schema.operations
    .map(
      (operation) =>
        `    private external fun blood_mobile_${snakeCase(schema.name)}_${snakeCase(operation.name)}(requestId: Long, requestHandle: Long): Long`,
    )
    .join("\n\n");

  return [
    `object Blood${schema.name} {`,
    functions,
    "",
    stubs,
    "}",
    "",
  ].join("\n");
}

function generateFake(schema: ModuleSchema): string {
  const operations = schema.operations
    .map((operation) => `    fn ${operation.name}(_request: ${operation.request}) -> ${operation.response} {}`)
    .join("\n");

  return [
    `namespace blood_mobile.modules.fake_${snakeCase(schema.name)}`,
    "",
    `service ${schema.name}Fake {`,
    operations,
    "}",
    "",
  ].join("\n");
}

export function generateArtifacts(schema: ModuleSchema): GeneratedArtifacts {
  return {
    blood: generateBlood(schema),
    header: generateHeader(schema),
    swift: generateSwift(schema),
    kotlin: generateKotlin(schema),
    fake: generateFake(schema),
  };
}
