import Capacitor
import StoreKit
import StoreKitTest
import XCTest
@testable import BudBoost

@available(iOS 17.0, *)
@MainActor
final class BuddyAppleStoreTests: XCTestCase {
    private let productID = "com.mirandastech.budboost.qa.credits"

    private struct BridgeError: Error {
        let code: String
    }

    private func testSession() throws -> SKTestSession {
        let resource = try XCTUnwrap(Bundle(for: BuddyAppleStoreTests.self).url(forResource: "BuddyStoreKitQA", withExtension: "storekit"))
        let session = try SKTestSession(contentsOf: resource)
        session.resetToDefaultState()
        session.clearTransactions()
        session.disableDialogs = true
        session.storefront = "BRA"
        session.locale = Locale(identifier: "pt_BR")
        return session
    }

    private func query(_ name: String, _ params: [String: Any] = [:], _ invoke: (CAPPluginCall) -> Void) async throws -> [String: Any] {
        let callback = expectation(description: name)
        var answer: Result<[String: Any], BridgeError>?
        let call = CAPPluginCall(callbackId: UUID().uuidString, methodName: name, options: params, success: { result, _ in
            answer = .success(result?.data ?? [:])
            callback.fulfill()
        }, error: { error in
            answer = .failure(BridgeError(code: error?.code ?? "missing-error-code"))
            callback.fulfill()
        })
        invoke(try XCTUnwrap(call, "Could not create the StoreKit bridge call"))
        await fulfillment(of: [callback], timeout: 20)
        return try XCTUnwrap(answer, "StoreKit bridge did not answer").get()
    }

    private func expectRejection(_ code: String, _ name: String, _ params: [String: Any], _ invoke: (CAPPluginCall) -> Void) async throws {
        do {
            _ = try await query(name, params, invoke)
            XCTFail("\(name) accepted a request that must be refused")
        } catch let error as BridgeError {
            XCTAssertEqual(error.code, code)
        }
    }

    private func scope(for account: UUID) -> [String: Any] {
        ["sessionId": UUID().uuidString, "appAccountToken": account.uuidString, "productIds": [productID]]
    }

    private func unfinished(_ plugin: BuddyAppleStorePlugin, _ scope: [String: Any]) async throws -> [[String: String]] {
        let result = try await query("queryUnfinished", scope, plugin.queryUnfinished)
        return try XCTUnwrap(result["purchases"] as? [[String: String]])
    }

    private func price(in plugin: BuddyAppleStorePlugin) async throws -> String {
        let result = try await query("queryProducts", ["productIds": [productID]], plugin.queryProducts)
        let offers = try XCTUnwrap(result["products"] as? [[String: String]])
        XCTAssertEqual(offers.count, 1)
        let offer = try XCTUnwrap(offers.first)
        XCTAssertEqual(offer["productId"], productID)
        XCTAssertEqual(offer["title"], "Recarga de teste do Buddy")
        let price = try XCTUnwrap(offer["displayPrice"])
        let products = try await Product.products(for: [productID])
        let localProduct = try XCTUnwrap(products.first)
        XCTAssertEqual(localProduct.type, .consumable)
        XCTAssertEqual(price, localProduct.displayPrice)
        XCTAssertFalse(price.isEmpty)
        return price
    }

    private func purchaseRequest(_ scope: [String: Any], price: String) -> [String: Any] {
        scope.merging(["productId": productID, "displayPrice": price]) { _, value in value }
    }

    private func verifiedUnfinished(id: UInt64) async -> Transaction? {
        for await outcome in Transaction.unfinished {
            if case let .verified(transaction) = outcome, transaction.id == id { return transaction }
        }
        return nil
    }

    func testLocalConsumableRemainsUnfinishedUntilMatchingAcknowledgement() async throws {
        let session = try testSession()
        defer {
            session.clearTransactions()
            session.resetToDefaultState()
        }
        let installed = try await AppTransaction.shared
        guard case let .verified(app) = installed else { XCTFail("StoreKit did not verify the local app"); return }
        XCTAssertEqual(app.environment, .xcode)

        let standard = BuddyAppleStorePlugin()
        let local = BuddyAppleStorePlugin.localStoreKitForTesting()
        let available = try await query("availability", [:], local.availability)
        XCTAssertEqual(available["available"] as? Bool, true)
        let price = try await price(in: local)
        let owner = UUID()
        let first = scope(for: owner)
        let foreign = scope(for: UUID())
        let before = try await unfinished(local, first)
        XCTAssertTrue(before.isEmpty)
        try await expectRejection("apple-offer-changed", "launchPurchase", purchaseRequest(first, price: "invalid price"), local.launchPurchase)

        let purchase = try await query("launchPurchase", purchaseRequest(first, price: price), local.launchPurchase)
        XCTAssertEqual(purchase["status"] as? String, "purchased")
        let pending = try await unfinished(local, first)
        XCTAssertEqual(pending.count, 1)
        let proof = try XCTUnwrap(pending.first)
        let transactionId = try XCTUnwrap(proof["transactionId"].flatMap { UInt64($0) })
        let found = await verifiedUnfinished(id: transactionId)
        let transaction = try XCTUnwrap(found)
        XCTAssertEqual(transaction.environment, .xcode)
        XCTAssertEqual(transaction.appAccountToken, owner)
        XCTAssertEqual(transaction.purchasedQuantity, 1)
        XCTAssertEqual(proof["appAccountToken"], owner.uuidString)
        let jws = try XCTUnwrap(proof["signedTransactionInfo"])
        XCTAssertTrue(jws.split(separator: ".").count == 3, "Expected a compact signed transaction")

        let standardAvailability = try await query("availability", [:], standard.availability)
        XCTAssertEqual(standardAvailability["available"] as? Bool, false)
        try await expectRejection("apple-unavailable", "queryProducts", ["productIds": [productID]], standard.queryProducts)
        let refused = try await unfinished(standard, first)
        XCTAssertTrue(refused.isEmpty, "The default plugin must reject a verified Xcode transaction")

        let foreignProofs = try await unfinished(local, foreign)
        XCTAssertTrue(foreignProofs.isEmpty, "A second BudBoost account must not receive the proof")
        let next = scope(for: owner)
        let recovered = try await unfinished(local, next)
        XCTAssertTrue(recovered.first?["signedTransactionInfo"] == jws, "The owner's new session must recover the original proof")
        let acknowledgement: [String: Any] = ["transactionId": String(transactionId), "signedTransactionInfo": jws, "status": "granted"]
        let stale = first.merging(acknowledgement) { _, value in value }
        try await expectRejection("apple-scope", "finishTransaction", stale, local.finishTransaction)
        let accepted = next.merging(acknowledgement) { _, value in value }
        let incomplete = accepted.merging(["status": "pending"]) { _, value in value }
        try await expectRejection("apple-transaction", "finishTransaction", incomplete, local.finishTransaction)
        let stillUnfinished = await verifiedUnfinished(id: transactionId)
        XCTAssertNotNil(stillUnfinished)

        _ = try await query("finishTransaction", accepted, local.finishTransaction)
        let remaining = await verifiedUnfinished(id: transactionId)
        XCTAssertTrue(remaining == nil, "StoreKit should have finished the acknowledged purchase")
        let finalProofs = try await unfinished(local, next)
        XCTAssertTrue(finalProofs.isEmpty)
    }

    func testPendingPurchaseWaitsForStoreKitApproval() async throws {
        let session = try testSession()
        defer {
            session.clearTransactions()
            session.resetToDefaultState()
        }
        session.askToBuyEnabled = true
        let local = BuddyAppleStorePlugin.localStoreKitForTesting()
        let owner = UUID()
        let current = scope(for: owner)
        let price = try await price(in: local)
        _ = try await unfinished(local, current)
        let response = try await query("launchPurchase", purchaseRequest(current, price: price), local.launchPurchase)
        XCTAssertEqual(response["status"] as? String, "pending")
        let deferred = try await unfinished(local, current)
        XCTAssertTrue(deferred.isEmpty, "StoreKit has not approved a transaction yet")

        let transactions = session.allTransactions()
        XCTAssertEqual(transactions.count, 1)
        let deferredPurchase = try XCTUnwrap(transactions.first)
        try session.approveAskToBuyTransaction(identifier: deferredPurchase.identifier)
        var approved: [[String: String]] = []
        for _ in 0..<15 {
            approved = try await unfinished(local, current)
            if !approved.isEmpty { break }
            try await Task.sleep(nanoseconds: 200_000_000)
        }
        XCTAssertEqual(approved.count, 1)
        let proof = try XCTUnwrap(approved.first)
        XCTAssertEqual(proof["appAccountToken"], owner.uuidString)
        let transactionId = try XCTUnwrap(proof["transactionId"].flatMap { UInt64($0) })
        let approvedPurchase = await verifiedUnfinished(id: transactionId)
        XCTAssertNotNil(approvedPurchase, "An approved purchase remains unfinished before acknowledgement")
    }

    func testDeclinedAskToBuyDoesNotDeliverATransaction() async throws {
        let session = try testSession()
        defer {
            session.clearTransactions()
            session.resetToDefaultState()
        }
        session.askToBuyEnabled = true
        let local = BuddyAppleStorePlugin.localStoreKitForTesting()
        let owner = UUID()
        let current = scope(for: owner)
        let price = try await price(in: local)
        _ = try await unfinished(local, current)
        let response = try await query("launchPurchase", purchaseRequest(current, price: price), local.launchPurchase)
        XCTAssertEqual(response["status"] as? String, "pending")

        let deferred = try XCTUnwrap(session.allTransactions().first { $0.productIdentifier == productID })
        XCTAssertTrue(deferred.pendingAskToBuyConfirmation)
        try session.declineAskToBuyTransaction(identifier: deferred.identifier)
        var resolved = false
        for _ in 0..<15 {
            let stillPending = session.allTransactions().contains {
                $0.identifier == deferred.identifier && $0.pendingAskToBuyConfirmation
            }
            if !stillPending {
                resolved = true
                break
            }
            try await Task.sleep(nanoseconds: 200_000_000)
        }
        XCTAssertTrue(resolved, "StoreKit Test should resolve the decline")

        let delivered = try await unfinished(local, scope(for: owner))
        XCTAssertTrue(delivered.isEmpty, "A declined purchase must not expose a proof on reopening")
    }
}
