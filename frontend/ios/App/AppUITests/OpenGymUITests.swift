import XCTest

/**
 * Walks the iPhone app the way someone new does and checks what only a real phone shows: that the
 * end of a rest still arrives as a notification once the app has left the screen (RestAlertPlugin),
 * that a sheet with a text field stays above the keyboard, and that the training reminder and the
 * missed-day nudge are really pending with iOS once switched on. Run by .github/workflows/ios.yml,
 * which adds this target to the project for the run only (ios/ci/add-ui-tests.rb). The run's
 * build carries no exercise media, so the screenshots it keeps show placeholders.
 */
final class OpenGymUITests: XCTestCase {
    let app = XCUIApplication()
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")

    override func setUp() {
        continueAfterFailure = false
    }

    private func shot(_ name: String) {
        let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }

    private func tap(_ e: XCUIElement, _ what: String, timeout: TimeInterval = 15) {
        XCTAssertTrue(e.waitForExistence(timeout: timeout), "\(what) did not show up")
        e.tap()
    }

    private func button(startingWith prefix: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", prefix)).firstMatch
    }

    /**
     * Full Body A from the start picker (components/StartSheets.jsx, #930) that Home's "Choose a
     * different workout" opens: a row for each routine, today's on top, each a button whose label
     * starts with the routine's name ("Full Body A, 3 exercises"). On a day the plan schedules it
     * (a Monday) it is the row under Today, on any other day the one under Other routines.
     */
    private func startFullBodyA() {
        let row = button(startingWith: "Full Body A")
        XCTAssertTrue(row.waitForExistence(timeout: 15), "Full Body A did not show up")
        row.tap()
    }

    /**
     * "Use on this device", until home shows. On a slow simulator the first tap can land while the
     * page is still starting and go nowhere. The first-start steps come right after the choice
     * (views/PermissionSteps.jsx): notifications (allowed here, and so is the system's question)
     * and, on an iPhone with Apple Health, the Health step (Continue, then Don't Allow in the iOS
     * sheet). Nothing is tapped twice and
     * nothing in the app is tapped while a system alert is up: a late alert used to swallow one
     * tap and pass the next one through to home underneath (CI 10-13, the gym card opened).
     */
    /**
     * The "Want a 1-minute tour?" card (components/Tour.jsx) comes up a moment after the first
     * setup and is a modal web dialog: while it shows, home's buttons are not in the tree. Skip it.
     */
    private func skipTour() {
        let card = app.otherElements.matching(NSPredicate(format: "label BEGINSWITH %@", "Want a 1-minute tour?")).firstMatch
        guard card.waitForExistence(timeout: 4) else { return }
        let skip = app.buttons["Skip"].firstMatch
        if skip.exists && skip.isHittable { skip.tap() }
    }

    private func homeShows(_ timeout: TimeInterval) -> Bool {
        if app.buttons["Log"].firstMatch.waitForExistence(timeout: timeout) { return true }
        skipTour()
        return app.buttons["Log"].firstMatch.waitForExistence(timeout: 5)
    }

    private func chooseLocal() {
        if homeShows(45) { return }   // chosen in an earlier test
        let local = app.buttons["Use on this device"]
        XCTAssertTrue(local.waitForExistence(timeout: 60), "the onboarding choice did not show up")
        for _ in 0..<5 {
            if systemAlertUp() { allowSystemAlert(within: 20) }
            if local.exists && local.isHittable { local.tap() }
            passPermissionSteps()
            if homeShows(20) { return }
        }
        XCTFail("home never showed after the onboarding choice")
    }

    private func systemAlertUp() -> Bool { springboard.alerts.firstMatch.exists }

    /**
     * Both first-start steps, whichever show, each with its one Continue (App Review 5.1.1(iv)):
     * notifications, then the system's own Allow (waited for up to 20 s, the simulator can be slow
     * to ask); Apple Health, then Don't Allow in the iOS sheet, which leaves it off. Done when neither step is on screen any more.
     */
    private func passPermissionSteps() {
        let notifications = app.staticTexts["Never miss the end of a rest"]
        let health = app.staticTexts["Your workouts in Apple Health"]
        var allowedNotifications = false, declinedHealth = false
        let until = Date().addingTimeInterval(60)
        guard notifications.waitForExistence(timeout: 8) || health.exists else { return }
        while Date() < until {
            if systemAlertUp() { allowSystemAlert(within: 20); sleep(1); continue }
            if notifications.exists {
                if !allowedNotifications {
                    shot("0-permission-step")
                    let next = app.buttons["Continue"]
                    if next.exists { next.tap(); allowedNotifications = true }
                    // The system asks next; give it time before looking at the page again.
                    _ = springboard.alerts.firstMatch.waitForExistence(timeout: 20)
                }
                sleep(1)
                continue
            }
            if health.exists {
                if !declinedHealth {
                    shot("0b-apple-health-step")
                    let next = app.buttons["Continue"]
                    if next.exists { next.tap(); declinedHealth = true }
                }
                // The Health sheet is the app's own window, not a springboard alert.
                let dont = app.buttons["Don't Allow"]
                if dont.waitForExistence(timeout: 10) { dont.tap() }
                sleep(1)
                continue
            }
            // Neither shows: the next step may still be coming (the page checks each one first).
            if !health.waitForExistence(timeout: 3) && !notifications.exists { return }
        }
    }

    private func allowSystemAlert(within seconds: Int) {
        let allow = springboard.alerts.buttons["Allow"]
        for _ in 0..<seconds {
            if allow.exists { allow.tap(); return }
            sleep(1)
        }
    }

    /** A switch on, for sure: tapped until it reads on, a system question answered in between. */
    private func switchOn(_ sw: XCUIElement, _ what: String) {
        XCTAssertTrue(sw.waitForExistence(timeout: 15), "no \(what) switch")
        for _ in 0..<6 {
            if systemAlertUp() { allowSystemAlert(within: 5) }
            if (sw.value as? String) == "1" { return }
            sw.tap()
            allowSystemAlert(within: 5)
            sleep(1)
        }
        XCTAssertEqual(sw.value as? String, "1", "the \(what) switch did not stay on")
    }

    // XCTest runs a class's tests in name order: the keyboard check wants a plain home screen, and
    // this one leaves a workout running.
    func test2RestEndsWithANotificationInTheBackground() {
        app.launch()
        chooseLocal()
        shot("1-home")
        // A retry (-retry-tests-on-failure) starts where the failed try stopped: the plan loaded
        // and a workout running. Pick up from there instead of looking for the empty home again.
        let finish = app.buttons["Finish"]
        let resume = app.buttons["Resume"]
        if app.buttons["Load starter plan"].waitForExistence(timeout: 5) {
            tap(app.buttons["Load starter plan"], "Load starter plan")
            tap(button(startingWith: "Full Body"), "the Full Body plan")
        }
        if !finish.exists && resume.exists { resume.tap() }
        if !finish.waitForExistence(timeout: 5) {
            tap(app.buttons["Choose a different workout"], "Choose a different workout")
            startFullBodyA()
        }
        shot("2-workout")
        // The first set not yet ticked (Set 1 on a first try, the next one on a retry).
        // Pinned by its label, so the retry tap below can never land on the set after it.
        let open = app.switches.matching(NSPredicate(format: "label BEGINSWITH %@ AND label ENDSWITH %@ AND value == %@", "Set ", " done", "0")).firstMatch
        XCTAssertTrue(open.waitForExistence(timeout: 15), "no unticked set")
        let tick = app.switches[open.label]
        tap(tick, open.label)
        // The first rest asks for notifications; on a slow simulator the question can take a while.
        let countdown = button(startingWith: "1:")
        let allow = springboard.alerts.buttons["Allow"]
        var counting = false
        for i in 0..<40 {
            if allow.exists { allow.tap() }
            if countdown.exists { counting = true; break }
            // A tap that did not tick (something moved under it): once more, never on a ticked set.
            if i == 4, (tick.value as? String) == "0" { tick.tap() }
            sleep(1)
        }
        if allow.waitForExistence(timeout: 2) { allow.tap() }
        if !counting {
            shot("3-no-countdown")
            let tree = XCTAttachment(string: app.debugDescription)
            tree.name = "app tree without a countdown"
            tree.lifetime = .keepAlways
            add(tree)
        }
        XCTAssertTrue(counting, "no rest countdown after a set")
        shot("3-rest")

        XCUIDevice.shared.press(.home)
        // The rest is 90 s; its end has to arrive on its own, with the app in the background.
        // The title names the set waiting ("Rest’s over: Goblet Squat, 10 reps", lib/rest-next.js)
        // and is "Rest’s over. Next set!" only when nothing is left, so match what both share.
        let banner = springboard.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS[c] %@ OR label CONTAINS[c] %@", "Rest’s over", "Rest's over")).firstMatch
        let arrived = banner.waitForExistence(timeout: 120)
        shot("4-notification")
        XCTAssertTrue(arrived, "the end of the rest never arrived as a notification")
    }

    private enum ReminderKind: CaseIterable {
        case workout, nudge, checkin

        init?(id: Int) {
            switch id {
            case 1000...1059: self = .workout
            case 2000...2006: self = .nudge
            case 4000...4059: self = .checkin
            default: return nil
            }
        }
    }

    private struct PendingReminder {
        let id: Int
        let kind: ReminderKind
        let date: Date?
    }

    private let reminderCalendar = Calendar.current

    private func reminderFixture(_ days: [ReminderKind: Int], today: Date) throws -> String {
        let format = DateFormatter()
        format.locale = Locale(identifier: "en_US_POSIX")
        format.calendar = reminderCalendar
        format.timeZone = reminderCalendar.timeZone
        format.dateFormat = "yyyy-MM-dd"
        let yesterday = try XCTUnwrap(reminderCalendar.date(byAdding: .day, value: -1, to: today))
        let stamp = Int64(Date().timeIntervalSince1970 * 1000)
        let routineID = "reminder-fixture"
        let fixture: [String: Any] = [
            "_ts": stamp, "lang": "en", "active": NSNull(),
            "routines": [["id": routineID, "name": "Reminder fixture", "ex": []]],
            "week": Dictionary(uniqueKeysWithValues: (0...6).map { (String($0), [routineID]) }),
            "workouts": [[
                "id": "reminder-fixture-workout", "d": format.string(from: today), "name": "Reminder fixture",
                "start": stamp - 60_000, "end": stamp, "entries": [], "vol": 0, "prs": []
            ]],
            // Start the workout switch off so the real tap will request permission if needed.
            "reminder": ["on": false, "time": "08:00", "nudge": true, "tz": reminderCalendar.timeZone.identifier],
            "checkinReminder": ["on": true, "time": "07:30", "items": ["weight": ["every": 1, "since": format.string(from: yesterday)]]],
            "reminderPolicy": [
                "workoutDays": [try XCTUnwrap(days[.workout]) - 1],
                "nudgeDays": [try XCTUnwrap(days[.nudge]) - 1],
                "checkinDays": [try XCTUnwrap(days[.checkin]) - 1]
            ]
        ]
        return String(decoding: try JSONSerialization.data(withJSONObject: fixture), as: UTF8.self)
    }

    private func pendingReminders(_ probe: XCUIElement, phase: String,
                                  match: ([PendingReminder]) -> Bool) -> [PendingReminder] {
        var snapshot = ""
        var rows: [PendingReminder] = []
        for _ in 0..<35 {
            snapshot = probe.label
            if snapshot.hasPrefix("pending:") {
                rows = snapshot.dropFirst("pending:".count).split(separator: ",").compactMap { row in
                    let parts = row.split(separator: "@")
                    guard parts.count == 2, let id = Int(parts[0]), let kind = ReminderKind(id: id) else { return nil }
                    return PendingReminder(id: id, kind: kind, date: TimeInterval(parts[1]).map { Date(timeIntervalSince1970: $0) })
                }
                if match(rows) { break }
            }
            sleep(1)
        }
        let attachment = XCTAttachment(string: snapshot)
        attachment.name = phase + " · pending reminder IDs and Unix timestamps"
        attachment.lifetime = .keepAlways
        add(attachment)
        XCTAssertTrue(match(rows), "\(phase) did not match the iOS queue: \(snapshot)")
        return rows
    }

    private func reveal(_ element: XCUIElement) {
        for _ in 0..<8 {
            if element.exists && element.isHittable { return }
            app.swipeUp()
        }
        XCTAssertTrue(element.exists && element.isHittable, "\(element) did not become reachable")
    }

    private func openReminderFixtureSettings() {
        let settings = button(startingWith: "Settings")
        let releaseNotes = app.otherElements.matching(NSPredicate(
            format: "label BEGINSWITH %@ AND label ENDSWITH %@", "New in ", ", web dialog"
        )).firstMatch
        let acknowledge = releaseNotes.buttons["Nice!"].firstMatch
        let deadline = Date().addingTimeInterval(90)
        while Date() < deadline {
            if releaseNotes.exists {
                if acknowledge.exists && acknowledge.isHittable {
                    acknowledge.tap()
                    let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: releaseNotes)
                    XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 15), .completed, "the release notes did not close")
                }
            } else if settings.exists && settings.isHittable {
                settings.tap()
                return
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        XCTFail("Settings in the local Simulator build did not become reachable")
    }

    /**
     * In a Debug Simulator build with local mode, use a saved daily plan, a workout today and
     * different weekdays for each reminder. Check the actual local notification queue across a
     * seven-day pause and an early resume. The shape of the queue matters more than a count:
     * another type's day, a leftover date during pause, and an empty temporary queue all fail.
     */
    func test3ReminderAndNudgeArePendingNotifications() throws {
        let today = reminderCalendar.startOfDay(for: Date())
        let offsets: [ReminderKind: Int] = [.nudge: 1, .workout: 2, .checkin: 3]
        var days: [ReminderKind: Int] = [:]
        for (kind, offset) in offsets {
            let date = try XCTUnwrap(reminderCalendar.date(byAdding: .day, value: offset, to: today))
            days[kind] = reminderCalendar.component(.weekday, from: date)
        }
        app.launchArguments = ["-OpenGymUITestPending"]
        app.launchEnvironment["BUDBOOST_UITEST_REMINDER_FIXTURE"] = try reminderFixture(days, today: today)
        app.launch()
        openReminderFixtureSettings()
        tap(button(startingWith: "Reminders"), "Reminders")
        switchOn(app.switches["Workout day reminder"], "reminder")

        let probe = app.staticTexts["og-pending-notifications"]
        XCTAssertTrue(probe.waitForExistence(timeout: 20), "the pending-notifications probe is missing")
        let kinds = Set(ReminderKind.allCases)
        let matchesWeekdays: ([PendingReminder]) -> Bool = { rows in
            Set(rows.map(\.id)).count == rows.count && rows.allSatisfy { row in
                guard let date = row.date else { return false }
                return self.reminderCalendar.component(.weekday, from: date) == days[row.kind]
            }
        }
        let before = pendingReminders(probe, phase: "1-before-pause") { rows in
            matchesWeekdays(rows) && Set(rows.map(\.kind)) == kinds
        }

        let pause = app.buttons["Pausar por 7 dias"]
        reveal(pause)
        let pauseEnd = Date().addingTimeInterval(7 * 24 * 60 * 60)
        XCTAssertEqual(Set(before.filter { ($0.date ?? .distantFuture) < pauseEnd }.map(\.kind)), kinds,
                       "each kind must have an alert inside the pause to exercise cancellation")
        tap(pause, "Pausar por 7 dias")
        _ = pendingReminders(probe, phase: "2-paused") { rows in
            matchesWeekdays(rows) && Set(rows.map(\.kind)) == Set([.workout, .checkin]) &&
                rows.allSatisfy { ($0.date ?? .distantPast) >= pauseEnd }
        }

        tap(app.buttons["Retomar lembretes"], "Retomar lembretes")
        _ = pendingReminders(probe, phase: "3-resumed") { rows in
            matchesWeekdays(rows) && Set(rows.map(\.kind)) == kinds &&
                Set(rows.filter { ($0.date ?? .distantFuture) < pauseEnd }.map(\.kind)) == kinds
        }
    }

    func test4ServerReminderChecksKeepUnchangedAndRescheduledNotifications() throws {
        app.launchArguments = ["-BudBoostUITestServerReminderCheck"]
        app.launch()
        let stage = app.staticTexts["og-server-reminder-check"]
        let queue = app.staticTexts["og-pending-notifications"]
        let next = app.buttons["og-server-reminder-check-next"]
        let allow = springboard.alerts.buttons["Allow"]
        XCTAssertTrue(stage.waitForExistence(timeout: 20), "the server reminder fixture is missing")

        func reach(_ expected: String, askingPermission: Bool = false) {
            let deadline = Date().addingTimeInterval(32)
            while stage.label != expected && !stage.label.hasPrefix("Fixture failed:") && Date() < deadline {
                if askingPermission && allow.exists { allow.tap() }
                RunLoop.current.run(until: Date().addingTimeInterval(0.2))
            }
            XCTAssertEqual(stage.label, expected)
        }

        tap(next, "Prepare fixture")
        reach("Fixture ready", askingPermission: true)
        let initial = pendingReminders(queue, phase: "server-before-response") { rows in
            Set(rows.map(\.id)) == [1059, 2006, 4059] && rows.allSatisfy { $0.date != nil }
        }
        let originalWorkout = try XCTUnwrap(initial.first { $0.kind == .workout }?.date)
        let originalCheckin = try XCTUnwrap(initial.first { $0.kind == .checkin }?.date)

        tap(next, "Check one kind")
        reach("Only nudge removed")
        _ = pendingReminders(queue, phase: "server-selective-response") { rows in
            rows.count == 2 && rows.contains { $0.id == 1059 && $0.date == originalWorkout } &&
                rows.contains { $0.id == 4059 && $0.date == originalCheckin }
        }

        tap(next, "Check rescheduled notification")
        reach("Rescheduled workout preserved")
        _ = pendingReminders(queue, phase: "server-delayed-response") { rows in
            rows.count == 1 && rows.first?.id == 1059 && rows.first?.date == originalWorkout.addingTimeInterval(240)
        }

        tap(next, "Clear fixture")
        reach("Fixture cleared")
        _ = pendingReminders(queue, phase: "server-fixture-cleanup") { $0.isEmpty }
    }

#if BUDBOOST_UPGRADE_QA
    private let upgradeWorkoutNote = "offline upgrade marker"

    private func waitUntilGone(_ element: XCUIElement, timeout: TimeInterval) -> Bool {
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: element)
        return XCTWaiter.wait(for: [gone], timeout: timeout) == .completed
    }

    private func openUpgradeHistory() {
        let stats = app.buttons["Stats"].firstMatch
        let releaseNotes = app.otherElements.matching(NSPredicate(
            format: "label BEGINSWITH %@ AND label ENDSWITH %@", "New in ", ", web dialog"
        )).firstMatch
        let acknowledge = releaseNotes.buttons["Nice!"].firstMatch
        let tour = app.otherElements.matching(NSPredicate(
            format: "label BEGINSWITH %@", "Want a 1-minute tour?"
        )).firstMatch
        let skip = tour.buttons["Skip"].firstMatch
        let deadline = Date().addingTimeInterval(60)
        while Date() < deadline {
            if acknowledge.exists && acknowledge.isHittable {
                acknowledge.tap()
            } else if skip.exists && skip.isHittable {
                skip.tap()
            } else if stats.exists && stats.isHittable {
                stats.tap()
                tap(app.buttons["History"].firstMatch, "History")
                return
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        XCTFail("Stats was not reachable on the local profile")
    }

    private func verifyUpgradeWorkout(_ attachmentName: String) {
        let row = button(startingWith: "Freestyle")
        tap(row, "the saved workout")
        let dialog = app.otherElements["Freestyle, web dialog"].firstMatch
        XCTAssertTrue(dialog.waitForExistence(timeout: 15), "The saved workout details did not open")
        // WebKit can expose the exercise row as Other even though the markup uses a button.
        let exercise = dialog.descendants(matching: .any).matching(NSPredicate(
            format: "label BEGINSWITH %@ AND label CONTAINS %@ AND label CONTAINS %@",
            "Barbell Bench Press", "37×13", upgradeWorkoutNote
        )).firstMatch
        XCTAssertTrue(exercise.waitForExistence(timeout: 20), "The saved 37 kg × 13 set and its note were missing")
        let evidence = XCTAttachment(string: exercise.label)
        evidence.name = attachmentName
        evidence.lifetime = .keepAlways
        add(evidence)
    }

    private func enterUpgradeWorkout(_ text: String, into input: XCUIElement) {
        func waitForValue(_ value: String) -> Bool {
            let expected = XCTNSPredicateExpectation(
                predicate: NSPredicate(format: "value == %@", value), object: input)
            return XCTWaiter.wait(for: [expected], timeout: 5) == .completed
        }

        // On a slow Simulator the first key can get through while the rest of the event is lost.
        // Let WebKit acknowledge that key before typing the suffix.
        let firstKey = String(text.prefix(1))
        input.typeText(firstKey)
        _ = waitForValue(firstKey)

        for _ in 0..<2 {
            guard input.exists else { break }
            let value = (input.value as? String) ?? ""
            let prefix = value == input.placeholderValue ? "" : value
            if prefix == text { return }
            guard text.hasPrefix(prefix) else { break }
            input.typeText(String(text.dropFirst(prefix.count)))
            if waitForValue(text) { return }
        }

        let observed = input.exists ? (input.value as? String) : nil
        shot("Offline workout input did not match")
        XCTFail("Expected workout input \(String(reflecting: text)). Accessibility reported \(String(reflecting: observed)).")
    }

    // The two cases run individually with a real install over the baseline in between. The app
    // receives no launch fixture, and the second case never enters onboarding or saves a workout.
    func test5WriteOfflineWorkoutBeforeUpgrade() {
        app.launch()
        chooseLocal()
        openUpgradeHistory()
        XCTAssertTrue(app.staticTexts["No workouts yet. Your first one will land here."].waitForExistence(timeout: 20),
                      "The baseline must start with empty workout history")
        tap(app.buttons["Log a past workout"].firstMatch, "Log a past workout")
        let typeInstead = app.buttons["Type it out instead"].firstMatch
        XCTAssertTrue(typeInstead.waitForExistence(timeout: 15))
        reveal(typeInstead)
        typeInstead.tap()
        let input = app.textViews["Type a workout"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 15))
        reveal(input)
        input.tap()
        enterUpgradeWorkout("Bench press 37kg x 13 \(upgradeWorkoutNote)", into: input)

        let save = app.buttons["Save workout"].firstMatch
        let enabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == true"), object: save)
        if XCTWaiter.wait(for: [enabled], timeout: 15) != .completed {
            shot("Complete offline workout input did not enable saving")
            XCTFail("The complete workout input did not validate")
        }

        let keyboard = app.keyboards.firstMatch
        let done = app.toolbars.buttons["Done"].firstMatch
        if keyboard.exists && done.exists && done.isHittable {
            done.tap()
        }

        // The first tap can dismiss the keyboard without submitting. Wait for the form
        // before retrying so a slow save never gets a second tap on the history screen.
        var attempts = 0
        for _ in 0..<2 {
            guard save.exists else { break }
            if !save.isHittable { reveal(save) }
            guard save.exists && save.isEnabled && save.isHittable else { break }
            let frame = save.frame
            let center = CGPoint(x: frame.midX, y: frame.midY)
            guard !frame.isEmpty && app.frame.contains(center) else { break }
            guard !keyboard.exists || !keyboard.frame.contains(center) else { break }
            attempts += 1
            save.tap()
            if waitUntilGone(save, timeout: 10) { break }
        }
        if save.exists {
            shot("Offline workout form did not close")
            XCTFail("The workout form stayed open after \(attempts) Save taps. Save enabled: \(save.isEnabled), hittable: \(save.isHittable), keyboard present: \(keyboard.exists).")
        }
        verifyUpgradeWorkout("Workout details before upgrade")
    }

    func test6ReadOfflineWorkoutAfterUpgrade() {
        app.launch()
        openUpgradeHistory()
        verifyUpgradeWorkout("Workout details after upgrade")
    }
#endif

    func test1WeighInSheetStaysAboveTheKeyboard() {
        app.launch()
        chooseLocal()
        tap(app.buttons["Log"].firstMatch, "Log (body weight)")
        let field = app.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 15), "no weight field")
        // The sheet slides in; wait until the field is where a finger can reach it.
        for _ in 0..<20 where !field.isHittable { usleep(500_000) }
        field.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10), "no keyboard")
        shot("5-keyboard")
        // The sheet's Save is the last one: a new profile's streak rule card on home has its own.
        let saves = app.buttons.matching(NSPredicate(format: "label == %@", "Save"))
        XCTAssertTrue(saves.firstMatch.waitForExistence(timeout: 5), "no Save button")
        let save = saves.element(boundBy: saves.count - 1)
        let keyboardTop = app.keyboards.firstMatch.frame.minY
        XCTAssertLessThanOrEqual(save.frame.maxY, keyboardTop + 1, "Save sits under the keyboard")
    }
}
