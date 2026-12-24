import type { HostMessage, RequestId, UiEvent } from "./index.ts";

export type HostLifecycle = "created" | "resumed" | "suspended" | "closed";
export type UiInputEvent = Exclude<UiEvent, { readonly kind: "app_resume" } | { readonly kind: "app_suspend" }>;

export interface HostBridgeSnapshot {
  readonly lifecycle: HostLifecycle;
  readonly frame: number;
  readonly pendingRequests: readonly RequestId[];
}

export class HostBridgeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "HostBridgeError";
    this.code = code;
  }
}

export class HostBridge {
  private lifecycleState: HostLifecycle = "created";
  private frameSequence = 0;
  private readonly pending = new Set<RequestId>();

  private readonly emitMessage: (message: HostMessage) => void;

  constructor(emitMessage: (message: HostMessage) => void) {
    this.emitMessage = emitMessage;
  }

  get snapshot(): HostBridgeSnapshot {
    return {
      lifecycle: this.lifecycleState,
      frame: this.frameSequence,
      pendingRequests: [...this.pending],
    };
  }

  resume(): void {
    this.ensureOpen();
    if (this.lifecycleState === "resumed") return;
    this.lifecycleState = "resumed";
    this.emitMessage({ kind: "event", event: { kind: "app_resume" } });
  }

  suspend(): void {
    this.ensureOpen();
    if (this.lifecycleState !== "resumed") return;
    this.lifecycleState = "suspended";
    this.emitMessage({ kind: "event", event: { kind: "app_suspend" } });
  }

  close(): void {
    if (this.lifecycleState === "closed") return;
    this.lifecycleState = "closed";
    this.pending.clear();
  }

  frame(): number {
    if (this.lifecycleState !== "resumed") {
      throw new HostBridgeError("E_LIFECYCLE", "A frame requires a resumed host");
    }
    this.frameSequence += 1;
    return this.frameSequence;
  }

  input(event: UiInputEvent): void {
    if (this.lifecycleState !== "resumed") {
      throw new HostBridgeError("E_LIFECYCLE", "Input requires a resumed host");
    }
    this.emitMessage({ kind: "event", event });
  }

  begin(request: RequestId): void {
    this.ensureOpen();
    if (this.pending.has(request)) {
      throw new HostBridgeError("E_DUPLICATE_REQUEST", `Request is already pending: ${request}`);
    }
    this.pending.add(request);
  }

  complete(request: RequestId, payload: unknown): void {
    this.finish(request);
    this.emitMessage({ kind: "module_result", request, payload });
  }

  fail(request: RequestId, code: string, message: string): void {
    if (code.length === 0 || message.length === 0) {
      throw new HostBridgeError("E_INVALID_ERROR", "Module errors require a code and message");
    }
    this.finish(request);
    this.emitMessage({ kind: "module_error", request, code, message });
  }

  private ensureOpen(): void {
    if (this.lifecycleState === "closed") {
      throw new HostBridgeError("E_CLOSED", "The host bridge is closed");
    }
  }

  private finish(request: RequestId): void {
    if (!this.pending.delete(request)) {
      throw new HostBridgeError("E_UNKNOWN_REQUEST", `Request is not pending: ${request}`);
    }
  }
}
