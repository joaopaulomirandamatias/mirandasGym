import Capacitor
import UIKit
import UserNotifications
import WebKit
#if targetEnvironment(simulator)
import OSLog
#endif

/**
 * The app's own bridge view controller (Main.storyboard). Since Capacitor 6 the bridge only loads
 * the plugins that come from npm packages (packageClassList in capacitor.config.json); plugins
 * that live in the app itself are registered here, or the page finds none of them.
 */
class MainViewController: CAPBridgeViewController {
    /// The downloaded animation packs, read through Background Assets (AnimationPacksPlugin.swift).
    private let packFiles = AnimationPackSchemeHandler()

    #if DEBUG && targetEnvironment(simulator)
    private var serverReminderCheckProbe: SimulatorReminderCheckProbe?

    override open func viewDidLoad() {
        guard ProcessInfo.processInfo.arguments.contains("-BudBoostUITestServerReminderCheck") else {
            super.viewDidLoad()
            return
        }
        // Capacitor loads the page in super.viewDidLoad. Keep the page offline and out of the
        // fixture so that its foreground scheduler cannot change these pending requests.
        let host = UIView()
        host.backgroundColor = .systemBackground
        view = host
        serverReminderCheckProbe = SimulatorReminderCheckProbe(host: host)
    }
    #endif

    override open func webViewConfiguration(for instanceConfiguration: InstanceConfiguration) -> WKWebViewConfiguration {
        #if DEBUG && targetEnvironment(simulator)
        Self.installReminderFixture()
        #endif
        let config = super.webViewConfiguration(for: instanceConfiguration)
        config.setURLSchemeHandler(packFiles, forURLScheme: AnimationPackSchemeHandler.scheme)
        // Text size "Like the phone" (lib/display-prefs.js): Dynamic Type's size, there before the
        // page's first line runs, so nothing jumps. A WKWebView never scales our own font with it.
        config.userContentController.addUserScript(WKUserScript(source: MainViewController.textScaleScript(event: false),
                                                                injectionTime: .atDocumentStart, forMainFrameOnly: true))
        return config
    }

    #if targetEnvironment(simulator)
    override open func webView(with frame: CGRect, configuration: WKWebViewConfiguration) -> WKWebView {
        // Capacitor has attached its content controller by the time it creates the web view.
        EntrySmoke.install(in: configuration.userContentController)
        return super.webView(with: frame, configuration: configuration)
    }
    #endif

    /// Dynamic Type as a factor of the default size (Large, 17 pt body = 1), read through
    /// UIFontMetrics so every category, the accessibility ones too, maps the way UIKit scales body text.
    static func textScale() -> Double {
        let body = UIFontMetrics(forTextStyle: .body).scaledValue(for: 17)
        let k = Double(body / 17)
        return k.isFinite && k > 0 ? (k * 100).rounded() / 100 : 1
    }

    /// The page's copy of it; `event`: also tell a page that is already running (a change in Settings).
    static func textScaleScript(event: Bool) -> String {
        let set = "window.__ogTextScale=\(textScale());"
        return event ? set + "window.dispatchEvent(new Event('opengym:text-scale'));" : set
    }

    @objc private func textSizeChanged() {
        webView?.evaluateJavaScript(MainViewController.textScaleScript(event: true), completionHandler: nil)
    }

    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(PrintPlugin())
        bridge?.registerPluginInstance(SaveImagePlugin())
        bridge?.registerPluginInstance(RestAlertPlugin())
        bridge?.registerPluginInstance(DeviceAuthPlugin())
        bridge?.registerPluginInstance(OidcBrowserPlugin())
        bridge?.registerPluginInstance(AnimationPacksPlugin())
        bridge?.registerPluginInstance(NudgeCheckPlugin())
        bridge?.registerPluginInstance(GymReminderPlugin())
        bridge?.registerPluginInstance(GymMapPickerPlugin())
        bridge?.registerPluginInstance(WatchBridgePlugin())
        bridge?.registerPluginInstance(AppleHealthPlugin())
        bridge?.registerPluginInstance(BuddyAppleStorePlugin())
        bridge?.registerPluginInstance(PhoneWorkoutPlugin())
        bridge?.registerPluginInstance(WidgetBridgePlugin())
        bridge?.registerPluginInstance(LiveActivityPlugin())
        bridge?.registerPluginInstance(AppIconPlugin())
        bridge?.registerPluginInstance(NfcTagsPlugin())
        bridge?.registerPluginInstance(VoiceBridgePlugin())
        WidgetPreview.runIfAsked()
        NotificationCenter.default.addObserver(self, selector: #selector(textSizeChanged),
                                               name: UIContentSizeCategory.didChangeNotification, object: nil)
        #if DEBUG && targetEnvironment(simulator)
        // After loadView has finished: the view is the web view only once it has.
        if ProcessInfo.processInfo.arguments.contains(MainViewController.pendingProbeArgument) {
            DispatchQueue.main.async { [weak self] in self?.showPendingProbe() }
        }
        #endif
    }

    #if DEBUG && targetEnvironment(simulator)
    private static let pendingProbeArgument = "-OpenGymUITestPending"

    /// Seed the regular native state mirror before the app boots, on a disposable Simulator.
    /// The test still uses the app's own reminder screen, scheduler and notification permission.
    private static func installReminderFixture() {
        let process = ProcessInfo.processInfo
        guard process.arguments.contains(pendingProbeArgument),
              let fixture = process.environment["BUDBOOST_UITEST_REMINDER_FIXTURE"]?.data(using: .utf8) else { return }
        do {
            let manager = FileManager.default
            let documents = try manager.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            try fixture.write(to: documents.appendingPathComponent("opengym-state.json"), options: .atomic)
            let staged = documents.appendingPathComponent("opengym-state.next.json")
            if manager.fileExists(atPath: staged.path) { try manager.removeItem(at: staged) }
        } catch {
            NSLog("Could not install the reminder UI test fixture: %@", error.localizedDescription)
        }
    }

    /**
     * A UI test runs in its own process. Expose the actual pending reminder requests and their
     * trigger dates via a small accessibility label in the app process, only on a debug Simulator.
     */
    private func showPendingProbe() {
        // On the window, not inside the web view: what a WKWebView holds is its page as far as
        // accessibility goes, and a label among its subviews may never reach the test.
        guard let host = view.window else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in self?.showPendingProbe() }
            return
        }
        let label = UILabel()
        label.accessibilityIdentifier = "og-pending-notifications"
        label.font = .systemFont(ofSize: 8)
        label.textColor = .systemGray
        label.numberOfLines = 1
        label.isUserInteractionEnabled = false
        label.isAccessibilityElement = true
        label.text = "pending:"
        label.translatesAutoresizingMaskIntoConstraints = false
        host.addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: host.leadingAnchor, constant: 2),
            label.bottomAnchor.constraint(equalTo: host.bottomAnchor, constant: -2),
        ])
        Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak label] _ in
            UNUserNotificationCenter.current().getPendingNotificationRequests { requests in
                let reminders = requests.compactMap { request -> String? in
                    guard let id = Int(request.identifier),
                          (1000...1059).contains(id) || (2000...2006).contains(id) || (4000...4059).contains(id) else { return nil }
                    let date = (request.trigger as? UNTimeIntervalNotificationTrigger)?.nextTriggerDate()
                        ?? (request.trigger as? UNCalendarNotificationTrigger)?.nextTriggerDate()
                    let timestamp = date.map { String(Int($0.timeIntervalSince1970)) } ?? "-"
                    return "\(id)@\(timestamp)"
                }.sorted().joined(separator: ",")
                DispatchQueue.main.async {
                    guard let label = label else { return }
                    label.text = "pending:" + reminders
                    label.accessibilityLabel = "pending:" + reminders
                    label.superview?.bringSubviewToFront(label)
                }
            }
        }
    }
    #endif
}

#if DEBUG && targetEnvironment(simulator)
/// An isolated native UI for XCTest to advance each phase and inspect the actual iOS queue.
@MainActor private final class SimulatorReminderCheckProbe {
    private static let workout = 1059
    private static let nudge = 2006
    private static let checkin = 4059
    private static let kinds = ["workout": workout, "nudge": nudge, "checkin": checkin]
    private static let server = "https://reminders.budboost.invalid"
    private static let proofHeader = "X-BudBoost-Reminder-Fixture"
    private static let proof = "simulator-reminder-check"

    private enum Phase {
        case prepare, selective, delayed, cleanup, finished
    }

    private struct FixtureFailure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    private let center = UNUserNotificationCenter.current()
    private let status = UILabel()
    private let pending = UILabel()
    private let action = UIButton(type: .system)
    private var phase = Phase.prepare
    private var calendar = Calendar(identifier: .gregorian)
    private var original: [Int: Date] = [:]
    private var day = ""
    private lazy var session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [SimulatorReminderCheckProtocol.self]
        return URLSession(configuration: configuration)
    }()

    init(host: UIView) {
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        status.accessibilityIdentifier = "og-server-reminder-check"
        status.isAccessibilityElement = true
        status.numberOfLines = 0
        pending.accessibilityIdentifier = "og-pending-notifications"
        pending.isAccessibilityElement = true
        pending.text = "pending:"
        pending.numberOfLines = 0
        pending.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        action.accessibilityIdentifier = "og-server-reminder-check-next"
        action.addAction(UIAction { [weak self] _ in self?.advance() }, for: .touchUpInside)
        let stack = UIStackView(arrangedSubviews: [status, pending, action])
        stack.axis = .vertical
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        host.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: host.safeAreaLayoutGuide.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: host.safeAreaLayoutGuide.trailingAnchor, constant: -20),
            stack.centerYAnchor.constraint(equalTo: host.safeAreaLayoutGuide.centerYAnchor),
        ])
        show(.prepare, status: "Awaiting fixture", button: "Prepare fixture")
    }

    private func show(_ next: Phase, status message: String, button title: String?) {
        phase = next
        status.text = message
        action.setTitle(title, for: .normal)
        action.isEnabled = title != nil
    }

    private func advance() {
        let step = phase
        show(.finished, status: "Waiting for notification service", button: nil)
        Task {
            do {
                switch step {
                case .prepare:
                    try await prepare()
                    show(.selective, status: "Fixture ready", button: "Check one kind")
                case .selective:
                    try await check(original, cancelling: "nudge")
                    try await awaitPending(original.filter { $0.key != Self.nudge })
                    show(.delayed, status: "Only nudge removed", button: "Check rescheduled notification")
                case .delayed:
                    try await verifyLateResponse()
                    show(.cleanup, status: "Rescheduled workout preserved", button: "Clear fixture")
                case .cleanup:
                    removeFixture()
                    try await awaitPending([:])
                    show(.finished, status: "Fixture cleared", button: nil)
                case .finished:
                    break
                }
            } catch {
                removeFixture()
                show(.finished, status: "Fixture failed: \(error.localizedDescription)", button: nil)
            }
        }
    }

    private func prepare() async throws {
        guard try await center.requestAuthorization(options: [.alert]) else {
            throw FixtureFailure(message: "notification permission denied")
        }
        // Leave time for slow CI and keep every request, including the replacement, on one UTC day.
        let soon = Date().addingTimeInterval(20 * 60)
        let dayEnd = calendar.startOfDay(for: soon).addingTimeInterval(24 * 60 * 60)
        let start = Int((dayEnd.timeIntervalSince(soon) > 5 * 60 ? soon : dayEnd.addingTimeInterval(60)).timeIntervalSince1970)
        let formatter = DateFormatter()
        formatter.calendar = calendar
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = "yyyy-MM-dd"
        day = formatter.string(from: Date(timeIntervalSince1970: TimeInterval(start)))
        for (offset, id) in [Self.workout, Self.nudge, Self.checkin].enumerated() {
            let date = Date(timeIntervalSince1970: TimeInterval(start + offset * 30))
            try await schedule(id, at: date)
            original[id] = date
        }
        try await awaitPending(original)
    }

    private func verifyLateResponse() async throws {
        guard let originalWorkout = original[Self.workout] else {
            throw FixtureFailure(message: "missing original workout")
        }
        let newDate = originalWorkout.addingTimeInterval(240)
        var rescheduled = original.filter { $0.key != Self.nudge }
        rescheduled[Self.workout] = newDate
        try await check(original.filter { $0.key != Self.nudge }, cancelling: "workout") {
            // The stub has received the old request but holds its 200 until the same executor
            // used for disarm has acknowledged invalidation and XPC reports the replacement.
            await withCheckedContinuation { done in
                NudgeCheckPlugin.invalidateSimulatorCheck { done.resume() }
            }
            try await self.schedule(Self.workout, at: newDate)
            try await self.awaitPending(rescheduled)
        }
        // A current response then removes a different ID. Waiting for that XPC mutation avoids
        // accepting a snapshot taken before an erroneous removal from the older response.
        try await check(rescheduled, cancelling: "checkin")
        try await awaitPending([Self.workout: newDate])
    }

    private func check(_ expected: [Int: Date], cancelling kind: String,
                       beforeReply: (@MainActor () async throws -> Void)? = nil) async throws {
        var candidates: [String: [String: Any]] = [:]
        var query = ["date": day, "timeZone": "UTC"]
        for (kind, id) in Self.kinds {
            guard let date = expected[id] else { continue }
            let milliseconds = Int64(date.timeIntervalSince1970) * 1000
            query[kind + "At"] = String(milliseconds)
            candidates[kind] = ["id": id, "at": Double(milliseconds)]
        }
        let entry: [String: Any] = ["date": day, "candidates": candidates]
        let config: [String: Any] = [
            "server": Self.server, "headers": [Self.proofHeader: Self.proof], "timeZone": "UTC",
            "entries": [entry],
        ]
        var replySent = false
        var failure: Error?
        SimulatorReminderCheckProtocol.receive = { protocolStub in
            do {
                guard self.matches(protocolStub.request, query: query) else {
                    throw FixtureFailure(message: "unexpected reminder check request")
                }
                try await beforeReply?()
                replySent = try protocolStub.reply(date: self.day, cancelling: kind)
            } catch {
                failure = error
                protocolStub.fail(error)
            }
        }
        defer { SimulatorReminderCheckProtocol.receive = nil }
        await withCheckedContinuation { done in
            NudgeCheckPlugin.runSimulatorCheck(config, session: session) { done.resume() }
        }
        if let failure = failure { throw failure }
        guard replySent else { throw FixtureFailure(message: "no validated HTTP 200 sent for \(kind)") }
    }

    private func matches(_ request: URLRequest, query: [String: String]) -> Bool {
        guard request.httpMethod == "GET", let url = request.url,
              let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme == "https", parts.host == "reminders.budboost.invalid",
              parts.port == nil, parts.user == nil, parts.password == nil, parts.fragment == nil,
              parts.path == "/api/nudge-check", let items = parts.queryItems,
              items.count == query.count, Set(items.map(\.name)) == Set(query.keys),
              request.value(forHTTPHeaderField: Self.proofHeader) == Self.proof else { return false }
        return items.allSatisfy { query[$0.name] == $0.value }
    }

    private func schedule(_ id: Int, at date: Date) async throws {
        let content = UNMutableNotificationContent()
        content.title = "BudBoost Simulator fixture"
        content.body = "Reminder \(id)"
        var components = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
        components.timeZone = calendar.timeZone
        let trigger = UNCalendarNotificationTrigger(dateMatching: components, repeats: false)
        try await center.add(UNNotificationRequest(identifier: String(id), content: content, trigger: trigger))
    }

    private func awaitPending(_ expected: [Int: Date]) async throws {
        let deadline = ProcessInfo.processInfo.systemUptime + 10
        repeat {
            let requests = await center.pendingNotificationRequests()
            var matches: [Int: Date] = [:]
            let rows = requests.compactMap { request -> String? in
                guard let id = Int(request.identifier), Self.kinds.values.contains(id) else { return nil }
                let date = (request.trigger as? UNCalendarNotificationTrigger)?.nextTriggerDate()
                matches[id] = date
                return "\(id)@\(date.map { String(Int($0.timeIntervalSince1970)) } ?? "-")"
            }
            pending.text = "pending:" + rows.sorted().joined(separator: ",")
            if matches == expected && rows.count == expected.count { return }
            try await Task.sleep(nanoseconds: 150_000_000)
        } while ProcessInfo.processInfo.systemUptime < deadline
        throw FixtureFailure(message: "unexpected notification queue: \(pending.text ?? "")")
    }

    private func removeFixture() {
        center.removePendingNotificationRequests(withIdentifiers: Self.kinds.values.map { String($0) })
    }
}

private final class SimulatorReminderCheckProtocol: URLProtocol {
    @MainActor static var receive: (@MainActor (SimulatorReminderCheckProtocol) async -> Void)?
    @MainActor private var stopped = false

    // Capture every request made with the injected session, including a wrong destination.
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Task { @MainActor in
            guard let receive = Self.receive else {
                fail(URLError(.unsupportedURL))
                return
            }
            await receive(self)
        }
    }

    override func stopLoading() {
        Task { @MainActor in stopped = true }
    }

    @MainActor func reply(date: String, cancelling kind: String) throws -> Bool {
        guard !stopped, let url = request.url, let client = client,
              let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                                             headerFields: ["Content-Type": "application/json"]) else { return false }
        let body: [String: Any] = ["date": date, "cancel": [kind]]
        let data = try JSONSerialization.data(withJSONObject: body)
        client.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client.urlProtocol(self, didLoad: data)
        client.urlProtocolDidFinishLoading(self)
        return true
    }

    @MainActor func fail(_ error: Error) {
        if !stopped { client?.urlProtocol(self, didFailWithError: error) }
    }
}
#endif

#if targetEnvironment(simulator)
/// Fixed startup milestones for an explicitly requested smoke run on a disposable simulator.
@MainActor private final class EntrySmoke: NSObject, WKScriptMessageHandler {
    private static let channel = "budboostEntrySmoke"
    private static let log = Logger(subsystem: "com.mirandastech.budboost", category: "entry-smoke")
    private static let stages: Set<String> = [
        "document-start", "document-ready", "root-rendered", "root-still-empty",
        "bridge-available", "boot-visible-after-timeout", "script-error", "asset-error", "promise-rejected",
    ]
    private var reported = Set<String>()

    static func install(in controller: WKUserContentController) {
        guard ProcessInfo.processInfo.arguments.contains("-BudBoostEntrySmoke") else { return }
        controller.add(EntrySmoke(), name: channel)
        controller.addUserScript(WKUserScript(source: #"""
        (() => {
          const report = stage => window.webkit.messageHandlers.budboostEntrySmoke.postMessage(stage);
          report('document-start');
          window.addEventListener('error', event => {
            if (event.target === window) report('script-error');
            else if (['SCRIPT', 'LINK'].includes(event.target?.tagName)) report('asset-error');
          }, true);
          window.addEventListener('unhandledrejection', () => report('promise-rejected'));
          document.addEventListener('DOMContentLoaded', () => {
            report('document-ready');
            if (typeof window.Capacitor?.getPlatform === 'function') report('bridge-available');
            const root = document.getElementById('root');
            if (root?.childElementCount) report('root-rendered');
            else if (root) {
              const observer = new MutationObserver(() => {
                if (!root.childElementCount) return;
                observer.disconnect();
                report('root-rendered');
              });
              observer.observe(root, { childList: true });
            }
            setTimeout(() => {
              if (!root?.childElementCount) report('root-still-empty');
              if (document.getElementById('boot')) report('boot-visible-after-timeout');
            }, 12000);
          }, { once: true });
        })();
        """#, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        log.notice("probe-installed")
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let stage = message.body as? String,
              Self.stages.contains(stage), reported.insert(stage).inserted else { return }
        Self.log.notice("\(stage, privacy: .public)")
    }
}
#endif
