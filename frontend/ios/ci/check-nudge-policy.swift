import Foundation

@main
enum NudgePolicyQA {
    static func main() throws {
        let date = "2030-01-01"
        let checkinAt = 1_893_459_600_000.0
        let workoutAt = 1_893_463_200_000.0
        let nudgeAt = 1_893_502_800_000.0
        let original: [String: Any] = [
            "date": date, "at": checkinAt, "reminder": [1000], "nudge": [2000],
            "candidates": [
                "checkin": ["at": checkinAt, "id": 4000],
                "workout": ["at": workoutAt, "id": 1000],
                "nudge": ["at": nudgeAt, "id": 2000],
            ],
        ]
        // The Keychain stores the plan as JSON. Exercise the same Foundation numeric bridging.
        let stored = try JSONSerialization.data(withJSONObject: ["entries": [original]])
        guard let config = try JSONSerialization.jsonObject(with: stored) as? [String: Any] else {
            preconditionFailure("Could not decode the plan fixture")
        }
        let initial = Date(timeIntervalSince1970: checkinAt / 1000 - 60)
        guard let pending = NudgeCheckPlan.upcoming(config, now: initial).first else {
            preconditionFailure("The plan should include all three future reminders")
        }
        let request = NudgeCheckPlan.requestItems(date, "UTC", pending)
        precondition(request.map(\.name) == ["date", "timeZone", "workoutAt", "nudgeAt", "checkinAt"])
        precondition(request.last?.value == "1893459600000")
        precondition(NudgeCheckPlan.idsToCancel(pending, ["date": date, "cancel": ["checkin"]]) == [4000])
        precondition(NudgeCheckPlan.idsToCancel(pending, ["date": date, "done": true, "cancel": []]).isEmpty)
        precondition(NudgeCheckPlan.idsToCancel(pending, ["date": date, "done": true]) == [1000, 2000])
        precondition(NudgeCheckPlan.idsToCancel(pending, ["date": date, "done": true, "cancel": true]).isEmpty)
        precondition(NudgeCheckPlan.idsToCancel(pending, ["date": "2030-01-02", "cancel": ["workout"]]).isEmpty)

        // A morning check-in already fired and a workout was cancelled. Keep the evening nudge.
        let afterCheckin = Date(timeIntervalSince1970: checkinAt / 1000 + 60)
        guard let evening = NudgeCheckPlan.upcoming(config, now: afterCheckin, cancelled: [1000]).first else {
            preconditionFailure("The evening nudge is still pending")
        }
        precondition(evening["at"] as? Double == nudgeAt)
        precondition(NudgeCheckPlan.requestItems(date, "UTC", evening).map(\.name) == ["date", "timeZone", "nudgeAt"])
        precondition(NudgeCheckPlan.idsToCancel(evening, ["date": date, "cancel": ["workout", "checkin"]]).isEmpty)

        let legacy: [String: Any] = ["date": date, "at": workoutAt, "reminder": [1000], "nudge": [2000]]
        precondition(NudgeCheckPlan.requestItems(date, nil, legacy).map(\.name) == ["date"])
        precondition(NudgeCheckPlan.idsToCancel(legacy, ["date": date, "done": false, "nudge": false]) == [2000])
        print("Swift reminder policy verified for current and legacy plans")
    }
}
