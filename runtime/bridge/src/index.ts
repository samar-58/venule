export type RequestId = string & { readonly __brand: "RequestId" };
export type NodeId = number & { readonly __brand: "NodeId" };

export type UiEvent =
  | { readonly kind: "press"; readonly node: NodeId }
  | { readonly kind: "text_change"; readonly node: NodeId; readonly value: string }
  | { readonly kind: "focus"; readonly node: NodeId; readonly focused: boolean }
  | { readonly kind: "scroll"; readonly node: NodeId; readonly offsetX: number; readonly offsetY: number }
  | { readonly kind: "app_resume" }
  | { readonly kind: "app_suspend" };

export type HostCommand =
  | { readonly kind: "wake"; readonly request: RequestId }
  | { readonly kind: "complete"; readonly request: RequestId; readonly ok: true }
  | { readonly kind: "fail"; readonly request: RequestId; readonly code: string; readonly message: string };

export type HostMessage =
  | { readonly kind: "event"; readonly event: UiEvent }
  | { readonly kind: "module_result"; readonly request: RequestId; readonly payload: unknown }
  | { readonly kind: "module_error"; readonly request: RequestId; readonly code: string; readonly message: string };

export * from "./host.ts";
export * from "./wire.ts";

export interface ModuleOperation {
  readonly name: string;
  readonly request: string;
  readonly response: string;
  readonly errors: readonly string[];
  /** Optional positional string argument names sent in `Request.args`. */
  readonly args?: readonly string[];
  /** Optional positional string value names returned in `Reply.values`. */
  readonly returns?: readonly string[];
  /** True when the operation sends a binary `Request.body`. */
  readonly binaryRequest?: boolean;
  /** True when the operation returns a binary `Reply.body`. */
  readonly binaryResponse?: boolean;
  /** True when the operation streams updates (`Reply.more == true`) until cancelled. */
  readonly streaming?: boolean;
}

export interface ModuleSchema {
  readonly name: string;
  readonly version: number;
  /** RPC namespace prefix on the phone bus (e.g. "device" for "device.haptic"). Defaults to snake_case(name). */
  readonly service?: string;
  readonly operations: readonly ModuleOperation[];
  readonly platforms: Readonly<Record<"ios" | "android", string>>;
}

export function requestId(value: string): RequestId {
  if (!/^[a-zA-Z0-9._-]+$/.test(value)) {
    throw new Error(`Invalid request id: ${value}`);
  }
  return value as RequestId;
}

export function nodeId(value: number): NodeId {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid node id: ${value}`);
  }
  return value as NodeId;
}

function validateStringArray(value: unknown, label: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item: unknown) => typeof item !== "string" || item.length === 0)) {
    throw new Error(`${label} must be an array of non-empty strings`);
  }
  return value as readonly string[];
}

export function validateModuleSchema(value: unknown): ModuleSchema {
  if (typeof value !== "object" || value === null) {
    throw new Error("Module schema must be an object");
  }

  const schema = value as Partial<ModuleSchema>;
  if (typeof schema.name !== "string" || schema.name.length === 0) {
    throw new Error("Module schema requires a non-empty name");
  }
  const version = schema.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new Error(`Module ${schema.name} requires a positive integer version`);
  }
  if (schema.service !== undefined && (typeof schema.service !== "string" || !/^[a-z][a-z0-9_]*$/.test(schema.service))) {
    throw new Error(`Module ${schema.name} service must be a lowercase snake_case identifier`);
  }
  const operationValues = schema.operations;
  if (!Array.isArray(operationValues) || operationValues.length === 0) {
    throw new Error(`Module ${schema.name} requires at least one operation`);
  }
  if (typeof schema.platforms !== "object" || schema.platforms === null) {
    throw new Error(`Module ${schema.name} requires iOS and Android implementations`);
  }

  const platforms = schema.platforms as Partial<ModuleSchema["platforms"]>;
  if (typeof platforms.ios !== "string" || typeof platforms.android !== "string") {
    throw new Error(`Module ${schema.name} requires iOS and Android implementations`);
  }

  const operations: ModuleOperation[] = [];
  for (const operationValue of operationValues) {
    const operation = operationValue as Partial<ModuleOperation>;
    if (typeof operation !== "object" || operation === null) {
      throw new Error(`Module ${schema.name} contains an invalid operation`);
    }
    if (
      typeof operation.name !== "string" ||
      operation.name.length === 0 ||
      typeof operation.request !== "string" ||
      typeof operation.response !== "string" ||
      !Array.isArray(operation.errors) ||
      operation.errors.some((error: unknown) => typeof error !== "string")
    ) {
      throw new Error(`Module ${schema.name} contains an invalid operation`);
    }
    const args = validateStringArray(operation.args, `Module ${schema.name}.${operation.name} args`);
    const returns = validateStringArray(operation.returns, `Module ${schema.name}.${operation.name} returns`);
    for (const [flagName, flagValue] of [
      ["binaryRequest", operation.binaryRequest],
      ["binaryResponse", operation.binaryResponse],
      ["streaming", operation.streaming],
    ] as const) {
      if (flagValue !== undefined && typeof flagValue !== "boolean") {
        throw new Error(`Module ${schema.name}.${operation.name} ${flagName} must be a boolean`);
      }
    }
    operations.push({
      name: operation.name,
      request: operation.request,
      response: operation.response,
      errors: operation.errors,
      ...(args === undefined ? {} : { args }),
      ...(returns === undefined ? {} : { returns }),
      ...(operation.binaryRequest === undefined ? {} : { binaryRequest: operation.binaryRequest }),
      ...(operation.binaryResponse === undefined ? {} : { binaryResponse: operation.binaryResponse }),
      ...(operation.streaming === undefined ? {} : { streaming: operation.streaming }),
    });
  }

  return {
    name: schema.name,
    version,
    ...(schema.service === undefined ? {} : { service: schema.service }),
    operations,
    platforms: { ios: platforms.ios, android: platforms.android },
  };
}
