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

/// One thing the phone reads from the computer, and the last answer. An older answer never takes the place of a
/// newer one, and a change that is confirmed stays when an answer comes that was asked for before it.
@MainActor
struct Load<Value> {
    private(set) var value: Value
    private let nothing: Value
    private var hasLoaded = false
    private var problem: String?
    /// The read the value is from. What was asked for before it no longer counts.
    private var answered = ReadClock.tick()
    private var asked: UInt64 = 0
    private var underWay: Set<UInt64> = []
    private var meanwhile: [(at: UInt64, change: (inout Value) -> Void)] = []

    init(_ nothing: Value) {
        self.nothing = nothing
        value = nothing
    }

    var state: LoadState {
        guard let problem else { return hasLoaded ? .loaded : .loading }
        return hasLoaded ? .stale(problem) : .failed(problem)
    }

    /// For decisions. What is from before decides nothing.
    var current: Value? { state == .loaded ? value : nil }

    // MARK: - Reading

    /// The last read has no end yet.
    var isUnderWay: Bool { underWay.contains(asked) }

    mutating func begin() -> UInt64 {
        asked = ReadClock.tick()
        underWay.insert(asked)
        return asked
    }

    /// False when something newer is here already. With a problem only this much is known, because the rest did not load.
    @discardableResult
    mutating func arrived(_ answer: Value, problem: String? = nil, turn: UInt64) -> Bool {
        defer { end(turn) }
        guard underWay.contains(turn), turn > answered else { return false }
        answered = turn
        value = answer
        for change in meanwhile where change.at > turn { change.change(&value) }
        hasLoaded = hasLoaded || problem == nil
        self.problem = problem
        return true
    }

    /// False when this says nothing, because something later was asked for.
    @discardableResult
    mutating func failed(_ why: String, turn: UInt64) -> Bool {
        defer { end(turn) }
        guard underWay.contains(turn), turn == asked, turn > answered else { return false }
        problem = why
        return true
    }

    /// Whoever asked has left. That says nothing about the computer.
    mutating func dropped(turn: UInt64) { end(turn) }

    private mutating func end(_ turn: UInt64) {
        underWay.remove(turn)
        let oldest = underWay.min() ?? .max
        meanwhile.removeAll { $0.at < oldest }
    }

    // MARK: - What comes without being read

    /// A change the computer has confirmed. It makes no old answer new and no missing one known.
    mutating func change(_ change: @escaping (inout Value) -> Void) {
        change(&value)
        if !underWay.isEmpty { meanwhile.append((ReadClock.tick(), change)) }
    }

    /// It was not even asked for, because the computer did not answer something else since then.
    mutating func missed(_ why: String, since start: UInt64) {
        if start > answered { problem = why }
    }

    /// Only what is asked for from now on counts. What is here stays until then, and is not the answer.
    mutating func startAgain() {
        answered = ReadClock.tick()
        hasLoaded = false
        problem = nil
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
