import Foundation

/// Counts what the phone asks for and what changes. One count for everything, so what was asked for before a
/// change, or for another computer, can always be told from what came after it.
@MainActor
enum ReadClock {
    private static var last: UInt64 = 0

    static func tick() -> UInt64 {
        last += 1
        return last
    }
}

/// A question without an answer, and why.
struct LoadFailure: Equatable {
    let turn: UInt64
    let why: String
}

/// One thing the phone reads from the computer, and the last answer. An older answer never takes the place of a
/// newer one, and a change that is confirmed stays when an answer comes that was asked for before it. A failure counts
/// from when it was asked for too: an older answer can fill the rows after it, and only a newer one ends it.
@MainActor
struct Load<Value> {
    private(set) var value: Value
    private let nothing: Value
    private var hasLoaded = false
    /// What the last answer itself was missing.
    private var gap: String?
    /// The latest question without an answer, and why.
    private var failure: LoadFailure?
    /// The same while a later question is still under way, which can say more.
    private var unsaid: LoadFailure?
    /// The read the value is from. What was asked for before it no longer counts.
    private(set) var answered = ReadClock.tick()
    private var underWay: Set<UInt64> = []
    private var meanwhile: [(at: UInt64, change: (inout Value) -> Void)] = []

    init(_ nothing: Value) {
        self.nothing = nothing
        value = nothing
    }

    private var problem: String? {
        if let failure, failure.turn > answered { return failure.why }
        return gap
    }

    var state: LoadState {
        guard let problem else { return hasLoaded ? .loaded : .loading }
        return hasLoaded ? .stale(problem) : .failed(problem)
    }

    /// For decisions. What is from before decides nothing.
    var current: Value? { state == .loaded ? value : nil }

    // MARK: - Reading

    /// An answer is still on its way that would count.
    var isUnderWay: Bool { underWay.contains { $0 > answered } }

    mutating func begin() -> UInt64 {
        let turn = ReadClock.tick()
        underWay.insert(turn)
        return turn
    }

    /// False when a newer answer is here already. With a problem only this much is known, because the rest did not load.
    @discardableResult
    mutating func arrived(_ answer: Value, problem: String? = nil, turn: UInt64) -> Bool {
        defer { end(turn) }
        guard underWay.contains(turn), turn > answered else { return false }
        answered = turn
        value = answer
        for change in meanwhile where change.at > turn { change.change(&value) }
        hasLoaded = hasLoaded || problem == nil
        gap = problem
        return true
    }

    /// What counts from now on. Nil while something later is under way, which can say more, or is here already.
    @discardableResult
    mutating func failed(_ why: String, turn: UInt64) -> LoadFailure? {
        if underWay.contains(turn), turn > answered, turn > unsaid?.turn ?? 0 { unsaid = LoadFailure(turn: turn, why: why) }
        return end(turn)
    }

    /// Whoever asked has left. That says nothing about the computer, but an earlier failure may have waited for it. Then
    /// that one counts from now on, and nobody else says so.
    @discardableResult
    mutating func dropped(turn: UInt64) -> LoadFailure? { end(turn) }

    private mutating func note(_ new: LoadFailure) -> LoadFailure? {
        guard new.turn > answered, new.turn > failure?.turn ?? 0 else { return nil }
        failure = new
        return new
    }

    @discardableResult
    private mutating func end(_ turn: UInt64) -> LoadFailure? {
        underWay.remove(turn)
        let oldest = underWay.min() ?? .max
        meanwhile.removeAll { $0.at < oldest }
        guard let unsaid, !underWay.contains(where: { $0 > unsaid.turn }) else { return nil }
        self.unsaid = nil
        return note(unsaid)
    }

    // MARK: - What comes without being read

    /// A change the computer has confirmed. It makes no old answer new and no missing one known.
    mutating func change(_ change: @escaping (inout Value) -> Void) {
        change(&value)
        if !underWay.isEmpty { meanwhile.append((ReadClock.tick(), change)) }
    }

    /// It was not even asked for, because the computer did not answer something else since then.
    mutating func missed(_ why: String, since start: UInt64) {
        _ = note(LoadFailure(turn: start, why: why))
    }

    /// Only what is asked for from now on counts. What is here stays until then, and is not the answer.
    mutating func startAgain() {
        answered = ReadClock.tick()
        hasLoaded = false
        gap = nil
    }

    mutating func forget() { self = Load(nothing) }
}

extension Load {
    /// The list as somebody changed it. Only what is new, different or gone counts as the change.
    mutating func set<Element: Identifiable & Equatable>(_ list: [Element]) where Value == [Element] {
        let before = Dictionary(value.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let gone = Set(before.keys).subtracting(list.map(\.id))
        let changed = list.enumerated().filter { before[$0.element.id] != $0.element }
        change { value in
            value.removeAll { gone.contains($0.id) }
            for (place, item) in changed {
                if let index = value.firstIndex(where: { $0.id == item.id }) {
                    value[index] = item
                } else {
                    value.insert(item, at: min(place, value.count))
                }
            }
        }
    }
}
