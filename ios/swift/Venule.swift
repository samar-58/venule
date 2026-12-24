@_exported import VenuleHost
@_exported import UIKit

/// Registers a service written in Swift, from `registerServices` of a class that follows `PhoneServices`:
///
///     import Venule
///
///     final class Echo: NSObject, PhoneServices {
///         static func registerServices() {
///             service("echo.say") { call in call.reply(call.arg(0)) }
///         }
///     }
///
/// Handlers run on the main thread and must not block it. Work that waits can go in a `Task`.
public func service(_ name: String, _ handler: @escaping @MainActor (PhoneCall) -> Void) {
    PhoneRegister(name) { call in
        guard let call else { return }
        MainActor.assumeIsolated { handler(call) }
    }
}

extension PhoneCall {
    /// Finishes the call. From any thread.
    public func reply(_ values: String..., body: Data = Data()) { reply(withValues: values, body: body) }
    /// Sends a partial reply and keeps the call open.
    public func send(_ values: String..., body: Data = Data()) { sendValues(values, body: body) }
    public func fail(_ reason: String) { fail(withReason: reason) }
}

// A call only holds what it was sent, and its replies may come from any thread.
extension PhoneCall: @retroactive @unchecked Sendable {}
