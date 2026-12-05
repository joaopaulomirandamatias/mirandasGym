import Capacitor
import Foundation
import StoreKit
import UIKit

@objc(BuddyAppleStorePlugin)
public class BuddyAppleStorePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "BuddyAppleStorePlugin"
    public let jsName = "BuddyAppleStore"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "availability", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "queryProducts", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "queryUnfinished", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "launchPurchase", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "finishTransaction", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "closeScope", returnType: CAPPluginReturnPromise),
    ]

    private struct Scope: Equatable {
        let session: UUID
        let account: UUID
        let saleProducts: Set<String>
        let recoverableProducts: Set<String>
    }

    private struct Proof {
        let transaction: Transaction
        let jws: String

        func payload(for account: UUID) -> [String: String] {
            [
                "transactionId": String(transaction.id),
                "productId": transaction.productID,
                "appAccountToken": account.uuidString,
                "signedTransactionInfo": jws,
            ]
        }
    }

    @MainActor private var scope: Scope?
    @MainActor private var proofs: [UInt64: Proof] = [:]
    @MainActor private var buying = false
    private var updates: Task<Void, Never>?

    #if DEBUG && targetEnvironment(simulator) && BUDBOOST_STOREKIT_TEST
    @MainActor private var usesLocalStoreKit = false

    /// This instance is created and invoked by hosted XCTest. The bridge registers the default instance.
    @MainActor static func localStoreKitForTesting() -> BuddyAppleStorePlugin {
        let plugin = BuddyAppleStorePlugin()
        plugin.usesLocalStoreKit = true
        return plugin
    }
    #endif

    override public func load() {
        NotificationCenter.default.addObserver(
            self, selector: #selector(becameActive), name: UIApplication.didBecomeActiveNotification, object: nil
        )
        updates = Task { @MainActor [weak self] in
            for await result in Transaction.updates {
                guard let self else { return }
                if let scope = self.scope, self.collect(result, for: scope) {
                    self.notifyListeners("transactionsChanged", data: [:])
                }
            }
        }
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        updates?.cancel()
    }

    @objc private func becameActive() {
        Task { @MainActor [weak self] in
            if let self, self.scope != nil {
                self.notifyListeners("transactionsChanged", data: [:])
            }
        }
    }

    @available(iOS 16, *)
    @MainActor private func accepts(_ environment: AppStore.Environment) -> Bool {
        #if DEBUG && targetEnvironment(simulator) && BUDBOOST_STOREKIT_TEST
        if usesLocalStoreKit { return environment == .xcode }
        #endif
        return environment == .sandbox
    }

    @MainActor private func isStoreAvailable() async -> Bool {
        guard #available(iOS 16, *),
              case let .verified(app)? = try? await AppTransaction.shared else { return false }
        return accepts(app.environment)
    }

    private func identifiers(_ call: CAPPluginCall) -> (UUID, UUID)? {
        guard let session = UUID(uuidString: call.getString("sessionId") ?? ""),
              let account = UUID(uuidString: call.getString("appAccountToken") ?? "") else { return nil }
        return (session, account)
    }

    private func productIDs(_ call: CAPPluginCall, key: String = "productIds", limit: Int = 12) -> Set<String>? {
        guard let values = call.getArray(key, String.self), values.count <= limit,
              values.allSatisfy({ $0.range(of: #"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$"#, options: .regularExpression) != nil }),
              values.count == Set(values).count else { return nil }
        return Set(values)
    }

    @MainActor private func collect(_ result: VerificationResult<Transaction>, for current: Scope) -> Bool {
        guard #available(iOS 16, *), scope == current,
              case let .verified(transaction) = result,
              accepts(transaction.environment), transaction.productType == .consumable,
              transaction.purchasedQuantity == 1, transaction.ownershipType == .purchased,
              transaction.appAccountToken == current.account,
              current.recoverableProducts.contains(transaction.productID) else { return false }
        let jws = result.jwsRepresentation
        if let previous = proofs[transaction.id],
           previous.jws == jws || previous.transaction.signedDate > transaction.signedDate ||
           (previous.transaction.revocationDate != nil && transaction.revocationDate == nil) {
            return false
        }
        proofs[transaction.id] = Proof(transaction: transaction, jws: jws)
        return true
    }

    @objc func availability(_ call: CAPPluginCall) {
        Task { @MainActor in
            call.resolve(["available": await self.isStoreAvailable()])
        }
    }

    @objc func queryProducts(_ call: CAPPluginCall) {
        guard let ids = productIDs(call) else { call.reject("Invalid products", "apple-products"); return }
        Task { @MainActor in
            guard await self.isStoreAvailable() else { call.reject("Sandbox required", "apple-unavailable"); return }
            do {
                let products = try await Product.products(for: ids).filter { $0.type == .consumable }
                call.resolve(["products": products.map { [
                    "productId": $0.id, "title": $0.displayName, "displayPrice": $0.displayPrice,
                ] }])
            } catch {
                call.reject("Could not load StoreKit products", "apple-products")
            }
        }
    }

    @objc func queryUnfinished(_ call: CAPPluginCall) {
        let history = call.options["recoveryProductIds"] == nil
            ? Set<String>()
            : productIDs(call, key: "recoveryProductIds", limit: 48)
        guard let (session, account) = identifiers(call), let ids = productIDs(call), let history else {
            call.reject("Invalid purchase scope", "apple-scope")
            return
        }
        let current = Scope(session: session, account: account, saleProducts: ids, recoverableProducts: ids.union(history))
        Task { @MainActor [weak self] in
            guard let self else { return }
            if self.scope != current {
                self.scope = current
                self.proofs.removeAll()
            }
            for await result in Transaction.unfinished {
                guard self.scope == current else { break }
                _ = self.collect(result, for: current)
            }
            let purchases = self.scope == current ? self.proofs.values.map { $0.payload(for: account) } : []
            call.resolve(["purchases": purchases])
        }
    }

    @objc func launchPurchase(_ call: CAPPluginCall) {
        guard let (session, account) = identifiers(call),
              let id = call.getString("productId"), let price = call.getString("displayPrice") else {
            call.reject("Invalid purchase", "apple-scope")
            return
        }
        Task { @MainActor [weak self] in
            guard let self, let current = self.scope, current.session == session, current.account == account,
                  current.saleProducts.contains(id), !self.buying else {
                call.reject("Purchase unavailable", "apple-scope")
                return
            }
            self.buying = true
            defer { self.buying = false }
            guard AppStore.canMakePayments, await self.isStoreAvailable(), self.scope == current else {
                call.reject("Sandbox purchase unavailable", "apple-unavailable")
                return
            }
            do {
                let products = try await Product.products(for: [id])
                guard self.scope == current else { call.reject("Account changed", "apple-scope"); return }
                guard let product = products.first(where: { $0.id == id && $0.type == .consumable }),
                      product.displayPrice == price else {
                    call.reject("The StoreKit offer changed", "apple-offer-changed")
                    return
                }
                let purchase = try await product.purchase(options: [.appAccountToken(account)])
                guard self.scope == current else { call.reject("Account changed", "apple-scope"); return }
                switch purchase {
                case let .success(result):
                    let collected = self.collect(result, for: current)
                    guard collected || self.proofs.values.contains(where: { $0.jws == result.jwsRepresentation }) else {
                        call.reject("Could not verify the StoreKit transaction", "apple-transaction")
                        return
                    }
                    call.resolve(["status": "purchased"])
                case .pending:
                    call.resolve(["status": "pending"])
                case .userCancelled:
                    call.resolve(["status": "cancelled"])
                @unknown default:
                    call.reject("Unknown purchase result", "apple-transaction")
                }
            } catch {
                call.reject("Could not open the StoreKit purchase", "apple-purchase")
            }
        }
    }

    @objc func finishTransaction(_ call: CAPPluginCall) {
        guard let (session, account) = identifiers(call),
              let id = UInt64(call.getString("transactionId") ?? ""),
              let jws = call.getString("signedTransactionInfo"),
              let status = call.getString("status"), ["granted", "revoked"].contains(status) else {
            call.reject("Invalid purchase acknowledgement", "apple-transaction")
            return
        }
        Task { @MainActor [weak self] in
            guard let self, let current = self.scope, current.session == session, current.account == account,
                  let proof = self.proofs[id], current.recoverableProducts.contains(proof.transaction.productID),
                  proof.jws == jws else {
                call.reject("The StoreKit transaction changed", "apple-scope")
                return
            }
            await proof.transaction.finish()
            if self.scope == current, self.proofs[id]?.jws == jws {
                self.proofs.removeValue(forKey: id)
            }
            call.resolve()
        }
    }

    @objc func closeScope(_ call: CAPPluginCall) {
        guard let (session, account) = identifiers(call) else { call.resolve(); return }
        Task { @MainActor [weak self] in
            if let self, self.scope?.session == session, self.scope?.account == account {
                self.scope = nil
                self.proofs.removeAll()
            }
            call.resolve()
        }
    }
}
