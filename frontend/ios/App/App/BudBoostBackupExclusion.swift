import Foundation
import Darwin

/// Protects BudBoost's own copies, including the app's WebKit data. HealthKit manages its own storage.
enum BudBoostBackupExclusion {
    static let mediaDirectory = "opengym-media"
    static let localDirectory = "NoCloud"
    static let webKitDirectory = "WebKit"
    static let watchFile = "watch-events.json"
    static let widgetFile = "widget.json"
    static let gymReminderFile = "gym-reminder.json"
    private static let stagingName = ".budboost-no-backup"

    private enum Failure: Error {
        case unexpectedLink
        case exclusionNotApplied
        case replacementFailed
    }

    static func prepareAtLaunch(appGroup: URL?) {
        let manager = FileManager.default
        prepare(
            documents: manager.urls(for: .documentDirectory, in: .userDomainMask).first,
            library: manager.urls(for: .libraryDirectory, in: .userDomainMask).first,
            support: manager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first,
            appGroup: appGroup
        )
    }

    static func prepare(documents: URL?, library: URL?, support: URL?, appGroup: URL?) {
        // Documents is BudBoost's sandbox here. Sharing/export stages in Caches and the user
        // chooses the external destination. A marked directory covers its descendants, including
        // new state mirrors and the staging and rotation files used by the JavaScript store.
        prepareDirectory(documents, label: "Documents")
        prepareDirectory(library?.appendingPathComponent(mediaDirectory, isDirectory: true), label: "Media")
        prepareDirectory(library?.appendingPathComponent(localDirectory, isDirectory: true), label: "NoCloud")
        // The WebView stores app data under this sandbox directory on iOS. WebKit can clear
        // its own exclusion on an individual origin after it ages. Mark the stable parent.
        prepareDirectory(library?.appendingPathComponent(webKitDirectory, isDirectory: true), label: "WebKit")
        protectExisting(support?.appendingPathComponent(watchFile), label: "Watch queue")
        protectExisting(support?.appendingPathComponent(gymReminderFile), label: "Gym reminder")
        if let appGroup {
            protectExisting(appGroup.appendingPathComponent(widgetFile), label: "Widget snapshot")
        }
    }

    static func excludeDirectory(_ url: URL) throws {
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        try exclude(url)
    }

    static func exclude(_ url: URL) throws {
        guard try url.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink != true else {
            throw Failure.unexpectedLink
        }
        var entry = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try entry.setResourceValues(values)
        guard try isExcluded(url) else { throw Failure.exclusionNotApplied }
    }

    static func isExcluded(_ url: URL) throws -> Bool {
        // Read through a fresh URL to verify the filesystem value after a write or replacement.
        let entry = URL(fileURLWithPath: url.path, isDirectory: url.hasDirectoryPath)
        return try entry.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true
    }

    /// For individual files in otherwise shared parents. Stage under a protected sibling folder
    /// on the same volume and set the file's own flag before the atomic rename to its destination.
    static func write(_ data: Data, to destination: URL, fileOptions: Data.WritingOptions = []) throws {
        let staging = destination.deletingLastPathComponent().appendingPathComponent(stagingName, isDirectory: true)
        try excludeDirectory(staging)
        let pending = staging.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: pending) }
        try data.write(to: pending, options: fileOptions.union(.withoutOverwriting))
        try exclude(pending)
        guard Darwin.rename(pending.path, destination.path) == 0 else { throw Failure.replacementFailed }
        if try !isExcluded(destination) { try exclude(destination) }
    }

    private static func prepareDirectory(_ url: URL?, label: String) {
        do {
            if let url { try excludeDirectory(url) }
        } catch {
            NSLog("BudBoost could not verify backup exclusion for %@", label)
        }
    }

    private static func protectExisting(_ url: URL?, label: String) {
        guard let url, FileManager.default.fileExists(atPath: url.path) else { return }
        do {
            try exclude(url)
        } catch {
            NSLog("BudBoost could not verify backup exclusion for %@", label)
        }
    }
}
