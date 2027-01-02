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
        XCTAssertFalse(load.failed("No", turn: first))
        XCTAssertEqual(load.state, .loading)
        load.arrived(["a"], turn: second)
        XCTAssertEqual(load.state, .loaded)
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
        XCTAssertFalse(load.failed("No", turn: before))
        XCTAssertEqual(load.value, [])
        XCTAssertEqual(load.state, .loading)
    }

    func testAnAnswerInPartShowsWhatCameAndWhy() {
        load.arrived(["a"], problem: "One did not load", turn: load.begin())
        XCTAssertEqual(load.value, ["a"])
        XCTAssertEqual(load.state, .failed("One did not load"))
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
