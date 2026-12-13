import Foundation

/// Without arguments, test synthetic legacy files and the real Foundation exclusion API on macOS.
/// `--simulator-data PATH [--app-group PATH | --offline-upgrade]` inspects an installed app.
@main
enum BackupExclusionQA {
    private enum Failure: Error {
        case usage, fixture, simulator
    }

    static func main() throws {
        let args = Array(CommandLine.arguments.dropFirst())
        if args.isEmpty {
            try fixture()
        } else if args.first == "--simulator-data",
                  args.count == 2 || (args.count == 3 && args[2] == "--offline-upgrade") ||
                  (args.count == 4 && args[2] == "--app-group") {
            let data = URL(fileURLWithPath: args[1], isDirectory: true)
            let group = args.count == 4 ? URL(fileURLWithPath: args[3], isDirectory: true) : nil
            try simulator(data: data, group: group, offlineUpgrade: args.count == 3)
        } else {
            print("Usage: backup-exclusion-qa [--simulator-data PATH [--app-group PATH | --offline-upgrade]]")
            throw Failure.usage
        }
    }

    private static func fixture() throws {
        let manager = FileManager.default
        let root = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? manager.removeItem(at: root) }
        let documents = root.appendingPathComponent("Documents", isDirectory: true)
        let library = root.appendingPathComponent("Library", isDirectory: true)
        let support = library.appendingPathComponent("Application Support", isDirectory: true)
        let group = root.appendingPathComponent("AppGroup", isDirectory: true)
        let exports = root.appendingPathComponent("External", isDirectory: true)
        let backups = documents.appendingPathComponent("openGym", isDirectory: true)
        let media = library.appendingPathComponent(BudBoostBackupExclusion.mediaDirectory, isDirectory: true)
        let webKit = library.appendingPathComponent(BudBoostBackupExclusion.webKitDirectory, isDirectory: true)
        var webOrigin = webKit.appendingPathComponent("WebsiteData/Default/fixture-origin", isDirectory: true)
        let webStorage = webOrigin.appendingPathComponent("LocalStorage", isDirectory: true)
        for dir in [backups, support, group, exports, media, webStorage] {
            try manager.createDirectory(at: dir, withIntermediateDirectories: true)
        }

        let watch = support.appendingPathComponent(BudBoostBackupExclusion.watchFile)
        let widget = group.appendingPathComponent(BudBoostBackupExclusion.widgetFile)
        let gymReminder = support.appendingPathComponent(BudBoostBackupExclusion.gymReminderFile)
        let health = documents.appendingPathComponent("opengym-health.json")
        let state = documents.appendingPathComponent("opengym-state.json")
        let stagedState = documents.appendingPathComponent("opengym-state.next.json")
        let stash = documents.appendingPathComponent("opengym-stash.json")
        let backup = backups.appendingPathComponent("opengym-backup-2030-01-02.json")
        let mediaIndex = media.appendingPathComponent("index.json")
        let webStorageFile = webStorage.appendingPathComponent("localstorage.sqlite3")
        let unrelatedWidgetFile = group.appendingPathComponent("other.json")
        let manualExport = exports.appendingPathComponent("opengym-backup-2030-01-02.json")
        let original = Data("{\"revision\":1}".utf8)
        let new = Data("{\"revision\":2}".utf8)
        let legacy = [watch, widget, gymReminder, health, state, stagedState, stash, backup, mediaIndex,
                      webStorageFile, unrelatedWidgetFile, manualExport]
        for url in legacy { try original.write(to: url) }
        try BudBoostBackupExclusion.exclude(webOrigin)

        let unrelated = [support, library, group, unrelatedWidgetFile, exports, manualExport]
        let oldFlags = try unrelated.map(BudBoostBackupExclusion.isExcluded)
        BudBoostBackupExclusion.prepare(documents: documents, library: library, support: support, appGroup: group)

        let noCloud = library.appendingPathComponent(BudBoostBackupExclusion.localDirectory, isDirectory: true)
        for (url, label) in [(documents, "Documents"), (noCloud, "NoCloud"), (media, "Media"), (webKit, "WebKit"),
                             (watch, "Watch"), (widget, "Widget"), (gymReminder, "Gym reminder")] {
            try require(try BudBoostBackupExclusion.isExcluded(url), label)
        }
        try require(try unrelated.map(BudBoostBackupExclusion.isExcluded) == oldFlags, "scope of exclusions")
        try require(try legacy.allSatisfy { try Data(contentsOf: $0) == original }, "legacy bytes preserved")

        // State files can be replaced under Documents. The folder's own exclusion must persist.
        try new.write(to: state, options: .atomic)
        try require(try BudBoostBackupExclusion.isExcluded(documents), "Documents after state replacement")
        try new.write(to: mediaIndex, options: .atomic)
        try require(try BudBoostBackupExclusion.isExcluded(media), "Media after index replacement")

        // WebKit can re-enable backup on an origin and replace a storage file underneath it.
        var originBackupPolicy = URLResourceValues()
        originBackupPolicy.isExcludedFromBackup = false
        try webOrigin.setResourceValues(originBackupPolicy)
        try new.write(to: webStorageFile, options: .atomic)
        try require(try BudBoostBackupExclusion.isExcluded(webKit), "WebKit parent after origin reset")
        try require(excludedAtOrAbove(webStorageFile, stop: library), "Storage after origin reset and file replacement")
        try require(try Data(contentsOf: webStorageFile) == new, "WebKit storage replaced bytes")

        for (url, label) in [(watch, "Watch"), (gymReminder, "Gym reminder")] {
            try manager.removeItem(at: url)
            try BudBoostBackupExclusion.write(original, to: url)
            try require(try BudBoostBackupExclusion.isExcluded(url), "first \(label) write")
        }
        for (url, label) in [(watch, "Watch"), (widget, "Widget"), (gymReminder, "Gym reminder")] {
            try BudBoostBackupExclusion.write(new, to: url)
            try require(try BudBoostBackupExclusion.isExcluded(url), "\(label) after replacement")
            try require(try Data(contentsOf: url) == new, "\(label) replaced bytes")
        }

        let uncreatable = root.appendingPathComponent("file-used-as-parent")
        try original.write(to: uncreatable)
        do {
            try BudBoostBackupExclusion.write(new, to: uncreatable.appendingPathComponent("widget.json"))
            try require(false, "blocked staging")
        } catch Failure.fixture {
            throw Failure.fixture
        } catch {
            try require(try Data(contentsOf: uncreatable) == original, "blocked staging preserved data")
        }
        print("Backup exclusion verified for existing files, first write, replacement and directory scope")
    }

    private static func require(_ condition: Bool, _ label: String) throws {
        guard condition else {
            print("Backup exclusion fixture failed: \(label)")
            throw Failure.fixture
        }
    }

    private static func simulator(data: URL, group: URL?, offlineUpgrade: Bool) throws {
        let library = data.appendingPathComponent("Library", isDirectory: true)
        let webKit = library.appendingPathComponent(BudBoostBackupExclusion.webKitDirectory, isDirectory: true)
        var targets = [
            ("Documents", data.appendingPathComponent("Documents", isDirectory: true)),
            ("NoCloud", library.appendingPathComponent(BudBoostBackupExclusion.localDirectory, isDirectory: true)),
            ("Media", library.appendingPathComponent(BudBoostBackupExclusion.mediaDirectory, isDirectory: true)),
            ("WebKit container", webKit),
        ]
        if offlineUpgrade {
            print("The offline upgrade checks the app container; the watch and widget require their own fixture")
        } else {
            targets.append(("Watch queue", library.appendingPathComponent("Application Support", isDirectory: true)
                .appendingPathComponent(BudBoostBackupExclusion.watchFile)))
        }
        if let group {
            targets.append(("Widget snapshot", group.appendingPathComponent(BudBoostBackupExclusion.widgetFile)))
        } else if !offlineUpgrade {
            print("App Group not supplied; widget snapshot unverified")
        }

        var failed = false
        for (label, url) in targets {
            let status = FileManager.default.fileExists(atPath: url.path)
                && (try? BudBoostBackupExclusion.isExcluded(url)) == true
            print("\(label): \(status ? "excluded" : "missing or unexcluded")")
            failed = failed || !status
        }
        // Verify that the persistent local storage exists under the excluded parent, without
        // reading its contents or printing any browser origin.
        let entries = FileManager.default.enumerator(at: webKit, includingPropertiesForKeys: [.isDirectoryKey], options: .skipsHiddenFiles)
        var found = 0
        var excluded = 0
        while let url = entries?.nextObject() as? URL {
            guard url.lastPathComponent == "LocalStorage",
                  (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true else { continue }
            found += 1
            entries?.skipDescendants()
            if excludedAtOrAbove(url, stop: data) { excluded += 1 }
        }
        print("WKWebView LocalStorage: \(excluded)/\(found) detected directories excluded")
        if found == 0 { print("WKWebView storage unverified; use a fixture that persists localStorage first") }
        if failed || found == 0 || excluded != found { throw Failure.simulator }
    }

    private static func excludedAtOrAbove(_ url: URL, stop: URL) -> Bool {
        var cursor = url.standardizedFileURL
        let root = stop.standardizedFileURL.path
        while cursor.path.hasPrefix(root + "/") {
            if (try? BudBoostBackupExclusion.isExcluded(cursor)) == true { return true }
            cursor.deleteLastPathComponent()
        }
        return false
    }
}
