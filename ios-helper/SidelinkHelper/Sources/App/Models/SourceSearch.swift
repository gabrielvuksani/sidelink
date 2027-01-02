import Foundation

/// An app in Search, from the source that has its newest version.
struct NewestSourceApp: Identifiable {
    let app: SourceAppDTO
    let sourceName: String

    var id: String { app.bundleIdentifier }
}

/// The same order as on the computer, in `src/shared/app-version.ts`. Both are tested with `tests/app-versions.json`.
///
/// 1.2.0-beta.1 comes before 1.2.0, and what follows a + only names a build. An ending such as the b3 in 1.0b3 can mean
/// a test version or a correction, so it only counts when both have one.
struct AppVersion {
    private var numbers: [Double] = []
    private var early = ""
    private var ending = ""

    static func isNewer(_ version: String?, than other: String?) -> Bool {
        guard let version else { return false }
        guard let other else { return true }
        return compare(version, other) == .orderedDescending
    }

    static func compare(_ a: String, _ b: String) -> ComparisonResult {
        let (left, right) = (AppVersion(a), AppVersion(b))
        for index in 0 ..< max(left.numbers.count, right.numbers.count) {
            let l = index < left.numbers.count ? left.numbers[index] : 0
            let r = index < right.numbers.count ? right.numbers[index] : 0
            if l != r { return l < r ? .orderedAscending : .orderedDescending }
        }
        if !left.early.isEmpty, !right.early.isEmpty { return compareEarly(left.early, right.early) }
        if left.early.isEmpty != right.early.isEmpty { return right.early.isEmpty ? .orderedAscending : .orderedDescending }
        guard !left.ending.isEmpty, !right.ending.isEmpty else { return .orderedSame }
        return left.ending.compare(right.ending, options: .numeric, locale: Locale(identifier: "en"))
    }

    private init(_ version: String) {
        var text = version.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.lowercased().hasPrefix("v") { text.removeFirst() }
        text = String(text.prefix { $0 != "+" })
        guard let found = text.range(of: "^[0-9]+(\\.[0-9]+)*", options: .regularExpression) else {
            ending = text
            return
        }
        numbers = text[found].split(separator: ".").compactMap { Double($0) }
        let rest = text[found.upperBound...]
        if rest.hasPrefix("-") { early = String(rest.dropFirst()) } else { ending = String(rest) }
    }

    /// Part by part: numbers as numbers and before words, and the shorter one first.
    private static func compareEarly(_ a: String, _ b: String) -> ComparisonResult {
        let left = a.split(separator: ".", omittingEmptySubsequences: false)
        let right = b.split(separator: ".", omittingEmptySubsequences: false)
        for (l, r) in zip(left, right) where l != r {
            switch (number(l), number(r)) {
            case (let l?, let r?) where l != r: return l < r ? .orderedAscending : .orderedDescending
            case (_?, _?): continue
            case (_?, nil): return .orderedAscending
            case (nil, _?): return .orderedDescending
            case (nil, nil): return l < r ? .orderedAscending : .orderedDescending
            }
        }
        if left.count == right.count { return .orderedSame }
        return left.count < right.count ? .orderedAscending : .orderedDescending
    }

    private static func number(_ part: Substring) -> Double? {
        !part.isEmpty && part.allSatisfy { $0.isASCII && $0.isNumber } ? Double(part) : nil
    }
}
