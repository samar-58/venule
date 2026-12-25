import StoreKit
import Venule

/// Purchases with StoreKit 2. Wire formats: purchases.blood.
final class Purchases: NSObject, PhoneServices {
    static func registerServices() {
        service("purchases.products") { call in Task { await Store.shared.products(call) } }
        service("purchases.buy") { call in Task { await Store.shared.buy(call) } }
        service("purchases.watch") { call in Store.shared.watch(call) }
        service("purchases.restore") { call in Task { await Store.shared.restore(call) } }
        service("purchases.finish") { call in Task { await Store.shared.finish(call) } }
        service("purchases.manage") { call in Task { await Store.shared.manage(call) } }
    }
}

@MainActor private final class Store {
    static let shared = Store()

    private var known: [String: Product] = [:]
    /// Everyone who watches, and what they were last told.
    private var watchers: [(call: PhoneCall, told: [String]?)] = []
    private var listening = false
    private var buying = false
    /// Looks for what is owned come one after another, so that an older answer can't overtake a newer one.
    private var looking: Task<[String], Never>?
    /// Transactions with nothing left to hand over, which would otherwise come back at every start.
    private var over: Set<UInt64> = []

    private init() {
        #if targetEnvironment(simulator)
        openTestStore()
        #endif
    }

    // ---- What is for sale ----

    func products(_ call: PhoneCall) async {
        let ids = call.args ?? []
        do {
            let found = try await Product.products(for: ids)
            for product in found { known[product.id] = product }
            var values: [String] = []
            for id in ids { if let product = found.first(where: { $0.id == id }) { values += await describe(product) } }
            call.reply(withValues: values, body: Data())
        } catch {
            call.fail(reason(error))
        }
    }

    private func describe(_ product: Product) async -> [String] {
        var offer = ["", "", "", ""]
        if let subscription = product.subscription, let first = subscription.introductoryOffer, await subscription.isEligibleForIntroOffer {
            offer = [first.displayPrice, micros(first.price), length(first.period), String(first.periodCount)]
        }
        return [
            product.id, product.displayName, product.description, product.displayPrice, micros(product.price),
            product.priceFormatStyle.currencyCode, product.subscription.map { length($0.subscriptionPeriod) } ?? "",
        ] + offer
    }

    // ---- Buying ----

    func buy(_ call: PhoneCall) async {
        if buying { return call.fail("busy") }
        buying = true
        defer { buying = false }
        guard AppStore.canMakePayments else { return call.fail("permission restricted") }
        var options: Set<Product.PurchaseOption> = []
        let account = call.arg(1) ?? ""
        if !account.isEmpty {
            guard let account = UUID(uuidString: account) else { return call.fail("bad account") }
            options.insert(.appAccountToken(account))
        }
        do {
            let id = call.arg(0) ?? ""
            if known[id] == nil { known[id] = try await Product.products(for: [id]).first }
            guard let product = known[id] else { return call.fail("not for sale") }
            guard !call.over else { return }
            guard let scene = call.presenter()?.viewIfLoaded?.window?.windowScene else { return call.fail("unavailable") }
            switch try await product.purchase(confirmIn: scene, options: options) {
            case .success(.verified):
                await tellAll()
                call.reply("bought")
            case .success(.unverified(_, let why)):
                NSLog("Venule: a purchase that Apple didn't sign: %@", String(describing: why))
                call.fail("refused")
            case .pending: call.reply("pending")
            case .userCancelled: call.fail("cancelled")
            @unknown default: call.fail("refused")
            }
        } catch {
            call.fail(reason(error))
        }
    }

    func finish(_ call: PhoneCall) async {
        // One that is gone was finished before.
        for await case .verified(let transaction) in Transaction.unfinished where String(transaction.id) == call.arg(0) { await transaction.finish() }
        await tellAll()
        call.reply()
    }

    func manage(_ call: PhoneCall) async {
        guard let scene = call.presenter()?.viewIfLoaded?.window?.windowScene else { return call.fail("unavailable") }
        do {
            try await AppStore.showManageSubscriptions(in: scene)
            await tellAll()
            call.reply()
        } catch {
            call.fail(reason(error))
        }
    }

    // ---- What is owned ----

    func watch(_ call: PhoneCall) {
        watchers.append((call, nil))
        call.onCancel = { [weak call] in MainActor.assumeIsolated { Store.shared.watchers.removeAll { $0.call === call } } }
        Task { await tellAll() }
        if listening { return }
        listening = true
        // Renewals, refunds, and what is bought elsewhere or agreed to later.
        Task { for await _ in Transaction.updates { await tellAll() } }
        Task { for await _ in Product.SubscriptionInfo.Status.updates { await tellAll() } }
        // A subscription can end without a word.
        NotificationCenter.default.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { _ in
            Task { await Store.shared.tellAll() }
        }
    }

    func restore(_ call: PhoneCall) async {
        do {
            try await AppStore.sync()
            call.reply(withValues: await tellAll(), body: Data())
        } catch {
            call.fail(reason(error))
        }
    }

    @discardableResult private func tellAll() async -> [String] {
        let before = looking
        let look = Task {
            _ = await before?.value
            return await owned()
        }
        looking = look
        let values = await look.value
        for i in watchers.indices where watchers[i].told != values {
            watchers[i].told = values
            watchers[i].call.sendValues(values, body: Data())
        }
        return values
    }

    private func owned() async -> [String] {
        var purchases: [UInt64: VerificationResult<Transaction>] = [:]
        for await one in Transaction.currentEntitlements { if case .verified(let transaction) = one { purchases[transaction.id] = one } }
        var unfinished: Set<UInt64> = []
        for await one in Transaction.unfinished {
            guard case .verified(let transaction) = one, !over.contains(transaction.id) else { continue }
            let ended = transaction.revocationDate != nil || transaction.isUpgraded || (transaction.expirationDate.map { $0 < .now } ?? false)
            if purchases[transaction.id] == nil && ended {
                over.insert(transaction.id)
                await transaction.finish()
                continue
            }
            unfinished.insert(transaction.id)
            purchases[transaction.id] = one
        }

        var suspended: Set<String> = []
        for await (_, statuses) in Product.SubscriptionInfo.Status.all {
            for status in statuses where status.state == .inBillingRetryPeriod {
                if case .verified(let transaction) = status.transaction { suspended.insert(transaction.productID) }
            }
        }

        var values = [String(suspended.count)] + suspended.sorted()
        for (id, one) in purchases.sorted(by: { $0.key < $1.key }) {
            guard case .verified(let transaction) = one else { continue }
            let (renewal, until) = await self.renewal(of: transaction)
            values += [
                String(id), transaction.productID, one.jwsRepresentation, String(transaction.purchasedQuantity), String(!unfinished.contains(id)),
                milliseconds(transaction.purchaseDate), String(transaction.ownershipType == .familyShared), renewal, until.map(milliseconds) ?? "",
            ]
        }
        return values
    }

    private func renewal(of transaction: Transaction) async -> (String, Date?) {
        guard transaction.productType == .autoRenewable else { return ("", nil) }
        guard let status = await transaction.subscriptionStatus, case .verified(let info) = status.renewalInfo else { return ("renews", transaction.expirationDate) }
        if status.state == .inGracePeriod { return ("failing", info.gracePeriodExpirationDate ?? transaction.expirationDate) }
        return (info.willAutoRenew ? "renews" : "ends", transaction.expirationDate)
    }
}

private func milliseconds(_ date: Date) -> String { String(Int64((date.timeIntervalSince1970 * 1000).rounded())) }

private func micros(_ price: Decimal) -> String {
    var exact = price * 1_000_000, whole = Decimal()
    NSDecimalRound(&whole, &exact, 0, .plain)
    return NSDecimalNumber(decimal: whole).stringValue
}

private func length(_ period: Product.SubscriptionPeriod) -> String {
    let unit = switch period.unit {
    case .day: "D"
    case .week: "W"
    case .month: "M"
    case .year: "Y"
    @unknown default: "D"
    }
    return "P\(period.value)\(unit)"
}

private func reason(_ error: Error) -> String {
    switch error {
    case StoreKitError.userCancelled: return "cancelled"
    case StoreKitError.networkError, is URLError: return "unreachable"
    case StoreKitError.notAvailableInStorefront, Product.PurchaseError.productUnavailable: return "not for sale"
    case Product.PurchaseError.purchaseNotAllowed: return "permission restricted"
    default:
        NSLog("Venule: the App Store refused: %@", String(describing: error))
        return "refused"
    }
}

#if targetEnvironment(simulator)
@MainActor private var testStore: AnyObject?

/// Sells what Purchases.storekit has, which is what Xcode does for an app it starts. The class for it comes with the
/// simulator, and code for iPhones never mentions it.
@MainActor private func openTestStore() {
    guard let file = Bundle.main.url(forResource: "Purchases", withExtension: "storekit") else { return }
    dlopen("/Developer/Library/Frameworks/StoreKitTest.framework/StoreKitTest", RTLD_NOW)
    let type = NSClassFromString("SKTestSession") as? NSObject.Type
    // It asks XCTest which app is tested, and ends the app when there is no XCTest, as in one that was just opened.
    let own: @convention(block) (AnyObject) -> NSString = { _ in (Bundle.main.bundleIdentifier ?? "") as NSString }
    if let type { class_replaceMethod(type, NSSelectorFromString("bundleID"), imp_implementationWithBlock(own), "@@:") }
    guard let type, let made = type.perform(NSSelectorFromString("alloc"))?.takeUnretainedValue(),
          let session = made.perform(NSSelectorFromString("initWithContentsOfURL:error:"), with: file, with: nil)?.takeUnretainedValue() else {
        NSLog("Venule: Purchases.storekit can't be used: %@", dlerror().map { String(cString: $0) } ?? "it isn't a StoreKit configuration")
        return
    }
    testStore = session
}
#endif
