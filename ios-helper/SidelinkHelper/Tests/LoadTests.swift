import XCTest
@testable import SidelinkHelper

/// The rules every list on the phone goes by.
@MainActor
final class LoadTests: XCTestCase {
    private var load = Load<[String]>([])

    func testAnOlderAnswerNeverTakesThePlaceOfANewerOne() {
        let first = load.begin()
        let second = load.begin()
        XCTAssertTrue(load.arrived(["new"], turn: second))
        XCTAssertFalse(load.arrived(["old"], turn: first))
        XCTAssertEqual(load.value, ["new"])
    }

    func testAnOlderAnswerCountsUntilTheNewerOneIsHere() {
        let first = load.begin()
        let second = load.begin()
        XCTAssertTrue(load.arrived(["old"], turn: first))
        XCTAssertEqual(load.value, ["old"])
        XCTAssertTrue(load.arrived(["new"], turn: second))
        XCTAssertEqual(load.value, ["new"])
    }

    func testAConfirmedChangeStaysWhenAnAnswerFromBeforeItComes() {
        let before = load.begin()
        load.change { $0.append("added") }
        load.arrived(["a"], turn: before)
        XCTAssertEqual(load.value, ["a", "added"])

        // What was asked for after it knows better.
        let after = load.begin()
        load.arrived(["a"], turn: after)
        XCTAssertEqual(load.value, ["a"])
    }

    func testAChangeBetweenTwoReadsIsOnlyAddedToTheFirst() {
        let before = load.begin()
        load.change { $0.append("added") }
        let after = load.begin()
        load.arrived(["a"], turn: before)
        XCTAssertEqual(load.value, ["a", "added"])
        load.arrived(["a", "added elsewhere"], turn: after)
        XCTAssertEqual(load.value, ["a", "added elsewhere"])
    }

    func testAChangeMakesNothingKnown() {
        load.change { $0.append("added") }
        XCTAssertEqual(load.state, .loading)
        XCTAssertNil(load.current)
        load.failed("No", turn: load.begin())
        load.change { $0.append("more") }
        XCTAssertEqual(load.state, .failed("No"))
    }

    func testWhatIsFromBeforeIsShownAndDecidesNothing() {
        load.arrived(["a"], turn: load.begin())
        XCTAssertEqual(load.current, ["a"])
        load.failed("No", turn: load.begin())
        XCTAssertEqual(load.state, .stale("No"))
        XCTAssertEqual(load.value, ["a"])
        XCTAssertNil(load.current)
    }

    func testAnEarlierFailureSaysNothingAboutALaterRead() {
        let first = load.begin()
        let second = load.begin()
        XCTAssertNil(load.failed("No", turn: first))
        XCTAssertEqual(load.state, .loading)
        load.arrived(["a"], turn: second)
        XCTAssertEqual(load.state, .loaded)
    }

    func testAFailureCountsFromWhenItWasAskedFor() {
        for hadSomething in [false, true] {
            load = Load([])
            if hadSomething { load.arrived(["before"], turn: load.begin()) }
            let first = load.begin()
            let second = load.begin()
            XCTAssertNotNil(load.failed("No", turn: second))
            XCTAssertTrue(load.arrived(["a"], turn: first), "It can fill the rows")
            XCTAssertEqual(load.value, ["a"])
            XCTAssertEqual(load.state, .stale("No"), "And the warning stays")
            XCTAssertNil(load.current)
            load.arrived(["b"], turn: load.begin())
            XCTAssertEqual(load.state, .loaded, "Only something asked for later ends it")
        }
    }

    func testWhatCouldNotBeAskedForCountsFromThenToo() {
        let first = load.begin()
        load.missed("No", since: ReadClock.tick())
        load.arrived(["a"], turn: first)
        XCTAssertEqual(load.value, ["a"])
        XCTAssertEqual(load.state, .stale("No"))
    }

    func testAnEarlierFailureIsSaidWhenTheLaterReadWasLeft() {
        let first = load.begin()
        let second = load.begin()
        XCTAssertNil(load.failed("No", turn: first))
        XCTAssertEqual(load.dropped(turn: second), LoadFailure(turn: first, why: "No"))
        XCTAssertEqual(load.state, .failed("No"))
    }

    /// Three questions that can end in every way and in every order, against the rule in its shortest form: the answer
    /// that was asked for last is shown, and a failure counts until something that was asked for after it has an answer.
    func testEveryOrderOfThreeReads() {
        enum End: CaseIterable { case arrives, fails, isLeft, couldNotAsk }
        let orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]
        var cases = 0
        for a in End.allCases { for b in End.allCases { for c in End.allCases { for order in orders {
            let ends = [a, b, c]
            var load = Load<String>("nothing")
            let turns = ends.map { $0 == .couldNotAsk ? ReadClock.tick() : load.begin() }
            for index in order {
                let before = load.state.problem
                var told: LoadFailure?
                switch ends[index] {
                case .arrives: load.arrived("\(index)", turn: turns[index])
                case .fails: told = load.failed("\(index)", turn: turns[index])
                case .isLeft: told = load.dropped(turn: turns[index])
                case .couldNotAsk: load.missed("\(index)", since: turns[index])
                }
                // Whoever makes a failure count also hears of it, or nobody would say it.
                if ends[index] == .fails || ends[index] == .isLeft, load.state.problem != before {
                    XCTAssertEqual(told?.why, load.state.problem, "\(ends) ending in the order \(order)")
                }
            }
            let answer = ends.lastIndex(of: .arrives)
            let failure = ends.lastIndex { $0 == .fails || $0 == .couldNotAsk }.flatMap { $0 > answer ?? -1 ? "\($0)" : nil }
            let expected: LoadState = answer == nil
                ? failure.map { .failed($0) } ?? .loading
                : failure.map { .stale($0) } ?? .loaded
            let what = "\(ends) ending in the order \(order)"
            XCTAssertEqual(load.value, answer.map { "\($0)" } ?? "nothing", what)
            XCTAssertEqual(load.state, expected, what)
            XCTAssertFalse(load.isUnderWay, what)
            cases += 1
        } } } }
        XCTAssertEqual(cases, 384)
    }

    func testNotAskingOnlyCountsWhenNothingCameSince() {
        let start = ReadClock.tick()
        load.arrived(["a"], turn: load.begin())
        load.missed("No", since: start)
        XCTAssertEqual(load.state, .loaded)
        load.missed("No", since: ReadClock.tick())
        XCTAssertEqual(load.state, .stale("No"))
    }

    func testStartingAgainLeavesEarlierReadsBehind() {
        load.arrived(["a"], turn: load.begin())
        let before = load.begin()
        load.startAgain()
        XCTAssertEqual(load.value, ["a"])
        XCTAssertEqual(load.state, .loading)
        XCTAssertFalse(load.arrived(["of another level"], turn: before))
        load.arrived(["b"], turn: load.begin())
        XCTAssertEqual(load.value, ["b"])
    }

    func testAnAnswerForAnotherComputerHasNowhereToGo() {
        let before = load.begin()
        load.forget()
        XCTAssertFalse(load.arrived(["of the other computer"], turn: before))
        XCTAssertNil(load.failed("No", turn: before))
        XCTAssertEqual(load.value, [])
        XCTAssertEqual(load.state, .loading)
    }

    func testAnAnswerInPartShowsWhatCameAndWhy() {
        load.arrived(["a"], problem: "One did not load", turn: load.begin())
        XCTAssertEqual(load.value, ["a"])
        XCTAssertEqual(load.state, .failed("One did not load"))
    }

    /// The later one was left. The one before it can still bring an answer that counts.
    func testItIsUnderWayAsLongAsAnAnswerCanStillCount() {
        var load = Load<[String]>([])
        let first = load.begin(), second = load.begin(), third = load.begin()
        load.dropped(turn: third)
        XCTAssertTrue(load.isUnderWay)
        load.arrived(["b"], turn: second)
        XCTAssertFalse(load.isUnderWay, "What the first one says is too old by now")
        load.arrived(["a"], turn: first)
        XCTAssertEqual(load.value, ["b"])
    }

    func testLeavingSaysNothing() {
        let turn = load.begin()
        XCTAssertTrue(load.isUnderWay)
        load.dropped(turn: turn)
        XCTAssertFalse(load.isUnderWay)
        XCTAssertEqual(load.state, .loading)
    }

    /// Setting a whole list only changes what is different in it.
    func testSettingAListKeepsWhatSomebodyElseChanged() throws {
        func account(_ id: String, _ status: String = "active") throws -> AccountDTO {
            try decoded(AccountDTO.self, StandInComputer.account(id, status: status))
        }
        var accounts = Load<[AccountDTO]>([])
        accounts.arrived([try account("one"), try account("two"), try account("three")], turn: accounts.begin())
        let before = accounts.begin()
        accounts.set([try account("one", "requires_2fa"), try account("three"), try account("four")])
        XCTAssertEqual(accounts.value.map(\.id), ["one", "three", "four"])

        accounts.arrived([try account("one"), try account("two"), try account("three", "locked")], turn: before)
        XCTAssertEqual(accounts.value, [try account("one", "requires_2fa"), try account("three", "locked"), try account("four")])
    }
}
