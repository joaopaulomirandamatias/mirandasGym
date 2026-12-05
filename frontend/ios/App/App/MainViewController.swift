import Capacitor
import UIKit
import UserNotifications
import WebKit

/**
 * The app's own bridge view controller (Main.storyboard). Since Capacitor 6 the bridge only loads
 * the plugins that come from npm packages (packageClassList in capacitor.config.json); plugins
 * that live in the app itself are registered here, or the page finds none of them.
 */
class MainViewController: CAPBridgeViewController {
    /// The downloaded animation packs, read through Background Assets (AnimationPacksPlugin.swift).
    private let packFiles = AnimationPackSchemeHandler()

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
