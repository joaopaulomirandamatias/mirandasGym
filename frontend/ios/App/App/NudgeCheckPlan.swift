import Foundation

/// Dates owned by the current reminder plan and the server checks allowed for those dates.
enum NudgeCheckPlan {
    private static let policyKinds = ["workout", "nudge", "checkin"]

    /// The days still ahead, soonest first.
    static func upcoming(_ config: [String: Any], now: Date = Date(), cancelled: Set<Int> = []) -> [[String: Any]] {
        let entries = config["entries"] as? [[String: Any]] ?? []
        let nowMs = now.timeIntervalSince1970 * 1000
        return entries.compactMap { entry -> [String: Any]? in
            guard let candidates = entry["candidates"] as? [String: [String: Any]] else {
                return (entry["at"] as? Double ?? 0) > nowMs ? entry : nil
            }
            let pending = candidates.filter { kind, candidate in
                guard let id = policyID(kind, candidate), let at = candidate["at"] as? Double else { return false }
                return at > nowMs && !cancelled.contains(id)
            }
            guard let next = pending.values.compactMap({ $0["at"] as? Double }).min() else { return nil }
            var current = entry
            current["at"] = next
            current["candidates"] = pending
            // Old servers still make the previous done/nudge decision. Never include a past ID.
            current["reminder"] = pending["workout"].flatMap { policyID("workout", $0) }.map { [$0] } ?? []
            current["nudge"] = pending["nudge"].flatMap { policyID("nudge", $0) }.map { [$0] } ?? []
            return current
        }.sorted { ($0["at"] as? Double ?? 0) < ($1["at"] as? Double ?? 0) }
    }

    private static func policyID(_ kind: String, _ candidate: [String: Any]) -> Int? {
        guard let id = candidate["id"] as? Int else { return nil }
        switch kind {
        case "workout": return (1000..<1060).contains(id) ? id : nil
        case "nudge": return (2000..<2007).contains(id) ? id : nil
        case "checkin": return (4000..<4060).contains(id) ? id : nil
        default: return nil
        }
    }

    static func requestItems(_ date: String, _ zone: String?, _ entry: [String: Any]) -> [URLQueryItem] {
        let legacy = [URLQueryItem(name: "date", value: date)]
        guard let zone, let candidates = entry["candidates"] as? [String: [String: Any]] else { return legacy }
        let times: [URLQueryItem] = policyKinds.compactMap { kind in
            guard let candidate = candidates[kind], let at = candidate["at"] as? Double,
                  let milliseconds = Int64(exactly: at) else { return nil }
            return URLQueryItem(name: kind + "At", value: String(milliseconds))
        }
        return times.isEmpty ? legacy : legacy + [URLQueryItem(name: "timeZone", value: zone)] + times
    }

    /// The current response cancels the listed kinds from this plan. An older server only
    /// answers for workouts and nudges. In either case an answer for another day takes nothing.
    static func idsToCancel(_ entry: [String: Any], _ answer: [String: Any]) -> [Int] {
        guard let date = entry["date"] as? String, answer["date"] as? String == date else { return [] }
        if let candidates = entry["candidates"] as? [String: [String: Any]], let encoded = answer["cancel"] {
            guard let kinds = encoded as? [String], kinds.count <= policyKinds.count,
                  Set(kinds).count == kinds.count, kinds.allSatisfy(policyKinds.contains) else { return [] }
            return kinds.compactMap { kind in candidates[kind].flatMap { policyID(kind, $0) } }
        }
        let reminder = (entry["reminder"] as? [Any] ?? []).compactMap { ($0 as? NSNumber)?.intValue }
        let nudge = (entry["nudge"] as? [Any] ?? []).compactMap { ($0 as? NSNumber)?.intValue }
        if answer["done"] as? Bool == true { return reminder + nudge }
        if answer["nudge"] as? Bool == false { return nudge }
        return []
    }
}
