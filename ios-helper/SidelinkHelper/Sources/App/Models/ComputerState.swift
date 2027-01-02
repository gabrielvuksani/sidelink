import Foundation

/// What the phone knows about SideLink on its computer. Every screen goes by this one.
enum ComputerState: CaseIterable {
    /// Nothing was asked yet, or SideLink there did not answer the last question.
    case notReached
    case answers
    /// It answers, and does not have what this app needs. Nothing can be started there before it is updated.
    case tooOld
}

/// How the last questions to the computer ended. Each counts from when it was asked, so one that fails late says nothing
/// about what was asked for after it. Only some questions tell how old SideLink there is. What they said stays until they
/// say something else, because it is as old as before when it answers again.
struct ComputerContact {
    private var answered: UInt64 = 0
    private var silent: UInt64 = 0
    private var age: (turn: UInt64, isTooOld: Bool) = (0, false)

    var state: ComputerState {
        guard answered > silent else { return .notReached }
        return age.isTooOld ? .tooOld : .answers
    }

    /// What was asked for with this turn is from now, and not from before it was silent.
    func hasAnsweredSince(_ turn: UInt64) -> Bool { state == .answers && turn > silent }

    /// No question has ended yet, so nobody knows whether it can be reached.
    var hasHeardNothingYet: Bool { answered == 0 && silent == 0 }

    mutating func hears(turn: UInt64, isTooOld: Bool? = nil) {
        answered = max(answered, turn)
        if let isTooOld, turn > age.turn { age = (turn, isTooOld) }
    }

    mutating func hearsNothing(turn: UInt64) { silent = max(silent, turn) }
}
