import Foundation
import Capacitor
import BackgroundTasks
import Security
import UserNotifications

/**
 * Rechecks upcoming workout reminders, nudges and check-ins the app scheduled on this phone.
 * The page hands over the paired account's request headers and future reminder times. When iOS
 * runs a BGAppRefreshTask, the plugin asks GET /api/nudge-check which scheduled kinds to cancel
 * under the account's current policy. A failed check leaves the pending notifications in place.
 *
 * Usage from JS:
 *   const NudgeCheck = registerPlugin('NudgeCheck');
 *   await NudgeCheck.arm({ server, headers, timeZone, entries });
 *   await NudgeCheck.disarm();
 *
 * The headers carry the pairing token, so the whole configuration lives in the Keychain (this
 * device only, readable after the first unlock, which a background task needs), not in a file.
 */
@objc(NudgeCheckPlugin)
public class NudgeCheckPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NudgeCheckPlugin"
    public let jsName = "NudgeCheck"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "arm", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "disarm", returnType: CAPPluginReturnPromise),
    ]

    /// Also in Info.plist (BGTaskSchedulerPermittedIdentifiers).
    static let taskId = "com.mirandastech.budboost.nudge-check"
    private static let account = "nudge-check"
    // Only mutate the plan and apply network results on this queue. The network itself
    // runs elsewhere, so a foreground sync can invalidate a check while it is in flight.
    private static let planQueue = DispatchQueue(label: "com.mirandastech.budboost.nudge-plan")
    private static var planRevision = UUID()

    private final class CheckedDays {
        var settled = Set<String>()
        var cancelled = Set<Int>()
    }

    @objc func arm(_ call: CAPPluginCall) {
        guard let server = call.getString("server"), !server.isEmpty else {
            call.reject("server is required")
            return
        }
        var value: [String: Any] = [
            "server": server,
            "headers": call.getObject("headers") ?? [:],
            "entries": call.getArray("entries") ?? [],
        ]
        if let zone = call.getString("timeZone") { value["timeZone"] = zone }
        let config = value
        Self.planQueue.async {
            guard Self.save(config) else {
                call.reject("could not keep the check")
                return
            }
            Self.invalidatePlan()
            Self.schedule(config)
            call.resolve()
        }
    }

    @objc func disarm(_ call: CAPPluginCall) {
        Self.planQueue.async {
            Self.invalidatePlan()
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.taskId)
            let status = SecItemDelete(Self.query() as CFDictionary)
            guard Self.canProceedAfterDeletingPlan(status) else {
                call.reject("could not clear the check")
                return
            }
            call.resolve()
        }
    }

    // Both bridge methods and network callbacks use planQueue.
    private static func invalidatePlan() {
        planRevision = UUID()
    }

    // MARK: the task

    /// From AppDelegate, before launching ends: iOS only hands a task to a handler registered then.
    static func registerTask() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: taskId, using: planQueue) { task in
            guard let refresh = task as? BGAppRefreshTask else { task.setTaskCompleted(success: false); return }
            run(refresh)
        }
    }

    /// Asks for a run some time before the next day's first notification: an hour ahead, or a
    /// quarter of an hour from now when that is already past. iOS picks the moment itself.
    private static func schedule(_ config: [String: Any], retry: Bool = false) {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: taskId)
        guard let next = NudgeCheckPlan.upcoming(config).first, let at = next["at"] as? Double else { return }
        let fires = Date(timeIntervalSince1970: at / 1000)
        let request = BGAppRefreshTaskRequest(identifier: taskId)
        let lead = retry && fires.timeIntervalSinceNow > 45 * 60 ? 30 * 60.0 : 3600
        request.earliestBeginDate = max(fires.addingTimeInterval(-lead), Date().addingTimeInterval(15 * 60))
        try? BGTaskScheduler.shared.submit(request)
    }

    private static func run(_ task: BGAppRefreshTask) {
        guard let config = load(), let server = config["server"] as? String else {
            task.setTaskCompleted(success: true)
            return
        }
        task.expirationHandler = checkReminders(config, server: server) { results in
            if let results {
                // Keep asking closer to the time for unsettled days, without ever re-saving
                // the old pairing after disarm or a new arm.
                var next = config
                next["entries"] = NudgeCheckPlan.upcoming(config, cancelled: results.cancelled)
                    .filter { !results.settled.contains($0["date"] as? String ?? "") }
                _ = save(next)
                schedule(next, retry: true)
            }
            task.setTaskCompleted(success: true)
        }
    }

    // Runs on planQueue and completes on it, so a current result may be persisted and scheduled
    // without an intervening arm or disarm. A nil result belongs to a replaced plan.
    private static func checkReminders(
        _ config: [String: Any], server: String, session: URLSession = .shared,
        completion: @escaping (CheckedDays?) -> Void
    ) -> () -> Void {
        let revision = planRevision
        // The days whose notifications fire within the next twelve hours: what a check now can still save.
        let now = Date()
        let horizon = now.addingTimeInterval(12 * 3600).timeIntervalSince1970 * 1000
        let soon = NudgeCheckPlan.upcoming(config, now: now).filter { ($0["at"] as? Double ?? .infinity) < horizon }
        let headers = config["headers"] as? [String: String] ?? [:]
        let group = DispatchGroup()
        var tasks: [URLSessionDataTask] = []
        let results = CheckedDays()
        for entry in soon {
            guard let date = entry["date"] as? String,
                  var parts = URLComponents(string: server + "/api/nudge-check") else { continue }
            parts.queryItems = NudgeCheckPlan.requestItems(date, config["timeZone"] as? String, entry)
            guard let url = parts.url else { continue }
            var request = URLRequest(url: url, timeoutInterval: 20)
            for (k, v) in headers { request.setValue(v, forHTTPHeaderField: k) }
            group.enter()
            let t = session.dataTask(with: request) { data, response, _ in
                planQueue.async {
                    defer { group.leave() }
                    guard revision == planRevision, (response as? HTTPURLResponse)?.statusCode == 200, let data = data,
                          let answer = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                          answer["date"] as? String == date else { return }
                    // IDs are reused on each foreground schedule. Cancel them only while
                    // this is still the plan the request was sent for.
                    let ids = NudgeCheckPlan.idsToCancel(entry, answer)
                    if !ids.isEmpty {
                        UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: ids.map { String($0) })
                    }
                    if entry["candidates"] != nil { results.cancelled.formUnion(ids) }
                    else if answer["done"] as? Bool == true { results.settled.insert(date) }
                }
            }
            tasks.append(t)
            t.resume()
        }
        group.notify(queue: planQueue) {
            completion(revision == planRevision ? results : nil)
        }
        return { [tasks] in tasks.forEach { $0.cancel() } }
    }

    #if DEBUG && targetEnvironment(simulator)
    // The Simulator fixture exercises the production check without loading or saving the Keychain.
    static func runSimulatorCheck(_ config: [String: Any], session: URLSession, completion: @escaping () -> Void) {
        planQueue.async {
            guard let server = config["server"] as? String else {
                completion()
                return
            }
            _ = checkReminders(config, server: server, session: session) { _ in completion() }
        }
    }

    static func invalidateSimulatorCheck(completion: @escaping () -> Void) {
        planQueue.async {
            invalidatePlan()
            completion()
        }
    }
    #endif

    // MARK: Keychain

    private static func canProceedAfterDeletingPlan(_ status: OSStatus) -> Bool {
        if status == errSecSuccess || status == errSecItemNotFound { return true }
        #if targetEnvironment(simulator)
        // Unsigned Simulator builds can run local alerts even without Keychain access.
        // The task and revision were already invalidated. Confirm this build cannot load an old plan.
        if status == errSecMissingEntitlement {
            let result = readPlanItem().status
            return result == errSecMissingEntitlement || result == errSecItemNotFound
        }
        #endif
        return false
    }

    private static func query() -> [String: Any] {
        return [kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: Bundle.main.bundleIdentifier ?? "com.mirandastech.budboost",
                kSecAttrAccount as String: account]
    }

    private static func save(_ config: [String: Any]) -> Bool {
        guard let data = SafeJSON.data(config) else { return false }
        let update = SecItemUpdate(query() as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if update != errSecItemNotFound { return update == errSecSuccess }
        var add = query()
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
    }

    private static func readPlanItem() -> (status: OSStatus, data: Data?) {
        var q = query()
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: AnyObject?
        let status = SecItemCopyMatching(q as CFDictionary, &out)
        return (status, out as? Data)
    }

    private static func load() -> [String: Any]? {
        let item = readPlanItem()
        guard item.status == errSecSuccess, let data = item.data else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
}
