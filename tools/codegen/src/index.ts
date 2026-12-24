import type { ModuleOperation, ModuleSchema } from "../../../runtime/bridge/src/index.ts";

/**
 * Unified native module code generator targeting Blood Mobile's real RPC bus:
 * - Blood: `Phone.<op>` senders and `<op>_reply` decoders over `blood_mobile_request`
 * - Header: C23 wire-contract constants for `blood_mobile_request`
 * - Objective-C: `ios/Phone<Name>.m` handlers using `PhoneRegister` + `PhoneCall`
 * - Java: `dev.bloodmobile.services.<ServiceClass>` static methods using `Call`
 * - Fake: deterministic `TestPhone` mock responders for headless Blood tests
 */
export interface GeneratedArtifacts {
  readonly blood: string;
  readonly header: string;
  readonly objc: string;
  readonly java: string;
  readonly fake: string;
}

function snakeCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function pascalCase(value: string): string {
  return snakeCase(value)
    .split("_")
    .filter(Boolean)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join("");
}

function camelCase(value: string): string {
  const pascal = pascalCase(value);
  return pascal.length === 0 ? "" : `${pascal.slice(0, 1).toLowerCase()}${pascal.slice(1)}`;
}

function servicePrefix(schema: ModuleSchema): string {
  return schema.service ?? snakeCase(schema.name);
}

export function serviceRpcName(schema: ModuleSchema, operation: ModuleOperation): string {
  return `${servicePrefix(schema)}.${snakeCase(operation.name)}`;
}

export function javaClassName(schema: ModuleSchema): string {
  return pascalCase(servicePrefix(schema));
}

export function objcFileName(schema: ModuleSchema): string {
  return `Phone${pascalCase(schema.name)}.m`;
}

function guardName(value: string): string {
  return `BLOOD_MOBILE_${snakeCase(value).toUpperCase()}_H`;
}

function operationArgs(operation: ModuleOperation): readonly string[] {
  return operation.args ?? [];
}

function operationReturns(operation: ModuleOperation): readonly string[] {
  return operation.returns ?? [];
}

function generateBlood(schema: ModuleSchema): string {
  const prefix = servicePrefix(schema);
  const wireLines = schema.operations.map((op) => {
    const rpc = `${prefix}.${snakeCase(op.name)}`;
    const argsDoc = operationArgs(op).join(", ");
    const retDoc = operationReturns(op).join(", ");
    const bodyIn = op.binaryRequest ? "body" : "[]";
    const mode = op.streaming ? "stream" : "ok";
    return `/// - \`${rpc}\`: args = [${argsDoc}], body = ${bodyIn} -> ${mode} [${retDoc}]`;
  });

  const methods = schema.operations.map((op) => {
    const opSnake = snakeCase(op.name);
    const rpc = `${prefix}.${opSnake}`;
    const args = operationArgs(op);
    const ret = operationReturns(op);
    const params = [
      "mut p: Phone",
      ...args.map((arg) => `${snakeCase(arg)}: str`),
      ...(op.binaryRequest ? ["move body: Vec<u8>"] : []),
    ].join(", ");
    const packedArgs = args.map((arg) => `${snakeCase(arg)}.clone()`).join(", ");
    const bodyArg = op.binaryRequest ? "move body" : "[]";
    const errorsComment = op.errors.length > 0 ? `/// Errors: ${op.errors.join(", ")}\n` : "";

    let decoder: string;
    if (ret.length === 0 && !op.binaryResponse) {
      decoder = [
        `/// Decodes a reply from \`${opSnake}\`.`,
        `pub fn ${opSnake}_reply(reply: Reply) -> Result<(), str> {`,
        `    if !reply.ok { return .Err(reply.error()) }`,
        `    .Ok(())`,
        `}`,
      ].join("\n");
    } else if (ret.length === 1 && !op.binaryResponse) {
      decoder = [
        `/// Decodes a reply from \`${opSnake}\`.`,
        `pub fn ${opSnake}_reply(reply: Reply) -> Result<str, str> {`,
        `    if !reply.ok { return .Err(reply.error()) }`,
        `    if reply.values.len() < 1u64 { return .Err("malformed ${opSnake} reply") }`,
        `    .Ok(reply.values[0u64].clone())`,
        `}`,
      ].join("\n");
    } else if (ret.length === 0 && op.binaryResponse) {
      decoder = [
        `/// Decodes a binary reply from \`${opSnake}\`.`,
        `pub fn ${opSnake}_reply(reply: Reply) -> Result<Vec<u8>, str> {`,
        `    if !reply.ok { return .Err(reply.error()) }`,
        `    .Ok(reply.body.clone())`,
        `}`,
      ].join("\n");
    } else {
      decoder = [
        `/// Decodes a reply from \`${opSnake}\`.`,
        `pub fn ${opSnake}_reply(reply: Reply) -> Result<Vec<str>, str> {`,
        `    if !reply.ok { return .Err(reply.error()) }`,
        `    if reply.values.len() < ${ret.length}u64 { return .Err("malformed ${opSnake} reply") }`,
        `    .Ok(reply.values.clone())`,
        `}`,
      ].join("\n");
    }

    return [
      `${errorsComment}pub fn Phone.${opSnake}(${params}) -> u32 {`,
      `    p.send("${rpc}", [${packedArgs}], ${bodyArg})`,
      `}`,
      "",
      decoder,
    ].join("\n");
  });

  return [
    `/// Generated Blood RPC bindings for module ${schema.name} (v${schema.version}).`,
    `/// iOS: ${schema.platforms.ios} | Android: ${schema.platforms.android}`,
    "///",
    "/// Wire formats:",
    ...wireLines,
    "namespace blood_mobile_host",
    "",
    ...methods.flatMap((block) => [block, ""]),
  ].join("\n");
}

function generateHeader(schema: ModuleSchema): string {
  const upperName = snakeCase(schema.name).toUpperCase();
  const defs = schema.operations.flatMap((op) => {
    const upperOp = snakeCase(op.name).toUpperCase();
    const rpc = serviceRpcName(schema, op);
    return [
      `#define BLOOD_MOBILE_${upperName}_${upperOp}_SERVICE "${rpc}"`,
      `#define BLOOD_MOBILE_${upperName}_${upperOp}_ARGC ${operationArgs(op).length}u`,
    ];
  });

  return [
    `#ifndef ${guardName(schema.name)}`,
    `#define ${guardName(schema.name)}`,
    "",
    "#include <stddef.h>",
    "#include <stdint.h>",
    "",
    `/* Module ${schema.name} v${schema.version} — routed over blood_mobile_request (typed C ABI). */`,
    ...defs,
    "",
    "void blood_mobile_request(",
    "    uint64_t handle,",
    "    uint32_t request,",
    "    const uint8_t *service,",
    "    size_t service_length,",
    "    const uint8_t *args,",
    "    size_t args_length,",
    "    const uint8_t *body,",
    "    size_t body_length);",
    "",
    `#endif /* ${guardName(schema.name)} */`,
    "",
  ].join("\n");
}

function generateObjc(schema: ModuleSchema): string {
  const modPascal = pascalCase(schema.name);
  const handlers = schema.operations.map((op) => {
    const fnName = `handle${modPascal}${pascalCase(op.name)}`;
    const args = operationArgs(op);
    const argReads = args.map((arg, index) => `    NSString *${camelCase(arg)} = [call arg:${index}];\n    (void)${camelCase(arg)};`);
    const bodyRead = op.binaryRequest ? ["    NSData *body = call.body;", "    (void)body;"] : [];
    const replyLine = op.streaming
      ? `    [call sendValues:@[] body:nil];`
      : `    [call replyWithValues:@[] body:nil];`;
    return [
      `static void ${fnName}(PhoneCall *call) {`,
      ...argReads,
      ...bodyRead,
      `    /* TODO: implement via ${schema.platforms.ios} */`,
      replyLine,
      `}`,
    ].join("\n");
  });

  const registrations = schema.operations.map((op) => {
    const fnName = `handle${modPascal}${pascalCase(op.name)}`;
    const rpc = serviceRpcName(schema, op);
    return `    PhoneRegister(@"${rpc}", ^(PhoneCall *call) { ${fnName}(call); });`;
  });

  return [
    `// Generated iOS host skeleton for module ${schema.name} (v${schema.version}).`,
    `// Platform implementation target: ${schema.platforms.ios}`,
    `#import "PhoneServices.h"`,
    "",
    ...handlers.flatMap((block) => [block, ""]),
    `__attribute__((constructor)) static void register${modPascal}Services(void) {`,
    ...registrations,
    `}`,
    "",
  ].join("\n");
}

function generateJava(schema: ModuleSchema): string {
  const className = javaClassName(schema);
  const methods = schema.operations.map((op) => {
    const methodName = camelCase(op.name);
    const args = operationArgs(op);
    const argReads = args.map((arg, index) => `        String ${camelCase(arg)} = call.arg(${index});`);
    const replyLine = op.streaming ? "        call.send();" : "        call.reply();";
    return [
      `    public static void ${methodName}(Call call) {`,
      ...argReads,
      `        // TODO: implement via ${schema.platforms.android}`,
      replyLine,
      `    }`,
    ].join("\n");
  });

  return [
    `// Generated Android host skeleton for module ${schema.name} (v${schema.version}).`,
    `// Platform implementation target: ${schema.platforms.android}`,
    `package dev.bloodmobile.services;`,
    "",
    `import dev.bloodmobile.Call;`,
    "",
    `public final class ${className} {`,
    `    private ${className}() {}`,
    "",
    ...methods.flatMap((block) => [block, ""]),
    `}`,
    "",
  ].join("\n");
}

function generateFake(schema: ModuleSchema): string {
  const helpers = schema.operations.map((op) => {
    const opSnake = snakeCase(op.name);
    const rpc = serviceRpcName(schema, op);
    return [
      `/// Answers the newest pending \`${rpc}\` request in \`TestPhone\`.`,
      `pub fn answer_${opSnake}<A: ui.App<Msg> + MobileApp<Msg>, Msg: std.Clone + std.Storable>(`,
      `    mut phone: TestPhone<A, Msg>, move values: Vec<str>, move body: Vec<u8>,`,
      `) -> bool {`,
      `    let n = phone.requests.len()`,
      `    if n == 0u64 { return false }`,
      `    let req = phone.requests[n - 1u64].clone()`,
      `    if req.service != "${rpc}" { return false }`,
      `    phone.reply(req.id, true, move values, move body)`,
      `}`,
    ].join("\n");
  });

  return [
    `/// Generated headless TestPhone helpers for module ${schema.name} (v${schema.version}).`,
    "namespace blood_mobile_host",
    "",
    ...helpers.flatMap((block) => [block, ""]),
  ].join("\n");
}

export function generateArtifacts(schema: ModuleSchema): GeneratedArtifacts {
  return {
    blood: generateBlood(schema),
    header: generateHeader(schema),
    objc: generateObjc(schema),
    java: generateJava(schema),
    fake: generateFake(schema),
  };
}
