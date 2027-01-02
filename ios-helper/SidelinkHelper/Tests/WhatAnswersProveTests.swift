import XCTest
@testable import SidelinkHelper

/// Everything that can happen to one key: how often it is sent, what becomes of each time, in which order the answers
/// come, when the phone asks about the key, and when the app is closed in between. The made-up computer knows the
/// truth, and the phone must never say more than is true.
final class WhatAnswersProveTests: XCTestCase {
    /// What becomes of one time it is sent.
    private enum Fate: CaseIterable {
        case answered, refused, neverLeft, lostOnTheWayBack, lostOnTheWayThere, arrivesLate

        var answer: UnansweredOrder.Answer {
            switch self {
            case .answered: return .task
            case .refused: return .refusal
            case .neverLeft: return .neverLeft
            case .lostOnTheWayBack, .lostOnTheWayThere, .arrivesLate: return .nothing
            }
        }
    }

    private enum Step: Equatable {
        /// It is sent, and its answer comes.
        case leaves(Int), ends(Int)
        /// The phone asks about the key, and the answer comes.
        case asks, hears
        case closesTheApp
    }

    private func order() -> UnansweredOrder {
        UnansweredOrder(key: "key", pairingId: "p", work: .renewal(appId: "x"), appName: "App", deviceName: "Test iPhone")
    }

    /// All ways to do the steps of several rows without changing the order inside one.
    private func mixes(_ rows: [[Step]]) -> [[Step]] {
        let rows = rows.filter { !$0.isEmpty }
        guard !rows.isEmpty else { return [[]] }
        return rows.indices.flatMap { index -> [[Step]] in
            var rest = rows
            let first = rest[index].removeFirst()
            return mixes(rest).map { [first] + $0 }
        }
    }

    func testThePhoneNeverSaysMoreThanIsTrue() {
        var cases = 0, givenUp = 0, withoutRecord = 0
        // The second time can only be sent after the first, and its answer can still come before that of the first.
        let ways = mixes([[.leaves(0), .leaves(1)], [.ends(0)], [.ends(1)], [.asks, .hears], [.closesTheApp]]).filter { way in
            way.firstIndex(of: .leaves(0))! < way.firstIndex(of: .ends(0))! && way.firstIndex(of: .leaves(1))! < way.firstIndex(of: .ends(1))!
        }
        for first in Fate.allCases { for second in Fate.allCases { for way in ways { for waitsLong in [false, true] {
            let fates = [first, second]
            let what = "\(fates), \(way), \(waitsLong ? "asks later" : "asks at once")"
            var now = Date(timeIntervalSince1970: 1_000_000)
            var saved: UnansweredOrder?
            var sendings: [UUID] = [UUID(), UUID()]
            var underWay: Set<Int> = []
            var closedDuring: Set<Int> = []
            var stillArriving: Set<Int> = []
            var computerHasIt = false
            var asked: (at: Date, answer: Bool)?
            var end: UnansweredOrder.End?

            for step in way {
                now += 1
                switch step {
                case .leaves(let index):
                    // With an end there is nothing to send again. The next press is a new wish.
                    if end != nil { continue }
                    var order = saved ?? order()
                    sendings[index] = UUID()
                    order.leaves(sendings[index], at: now)
                    saved = order
                    underWay.insert(index)
                    switch fates[index] {
                    case .answered, .lostOnTheWayBack: computerHasIt = true
                    case .arrivesLate: stillArriving.insert(index)
                    case .refused, .neverLeft, .lostOnTheWayThere: break
                    }
                case .ends(let index):
                    guard underWay.remove(index) != nil, !closedDuring.contains(index), end == nil, var order = saved else { continue }
                    end = order.hears(fates[index].answer, to: sendings[index])
                    saved = end == nil ? order : nil
                case .asks:
                    if waitsLong {
                        now += UnansweredOrder.longestWay + 1
                        if !stillArriving.isEmpty { computerHasIt = true }
                        stillArriving = []
                    }
                    asked = (now, computerHasIt)
                case .hears:
                    guard let asked, end == nil, var order = saved else { continue }
                    if asked.answer {
                        end = .taken
                        saved = nil
                    } else {
                        order.hearsOfNoRecord(askedAt: asked.at, isUnderWay: !underWay.subtracting(closedDuring).isEmpty)
                        saved = order
                    }
                case .closesTheApp:
                    closedDuring.formUnion(underWay)
                    saved = saved.map { try! JSONDecoder().decode(UnansweredOrder.self, from: JSONEncoder().encode($0)) }
                }

                if end == .startedNothing {
                    XCTAssertFalse(computerHasIt || !stillArriving.isEmpty, "It gave up a key that the computer has or will have: \(what)")
                }
                if end == .taken { XCTAssertTrue(computerHasIt, "It was never taken: \(what)") }
                if saved?.hasNoRecord == true {
                    XCTAssertFalse(computerHasIt || !stillArriving.isEmpty, "It said that there is no record: \(what)")
                    withoutRecord += 1
                }
            }

            // And it does not stay in doubt without a reason.
            let wasSentTwice = way.contains(.leaves(1))
            let heard = [0, 1].filter { !closedDuring.contains($0) && ($0 == 0 || wasSentTwice) }.map { fates[$0].answer }
            if end == nil { XCTAssertTrue(heard.contains(.nothing) || !closedDuring.isEmpty, "Everything is answered: \(what)") }
            if end == .startedNothing { givenUp += 1 }
            cases += 1
        } } } }
        XCTAssertGreaterThan(cases, 10_000)
        XCTAssertGreaterThan(givenUp, 100, "Or this never gives up a key")
        XCTAssertGreaterThan(withoutRecord, 100, "Or nobody is ever told to look")
    }

    func testWhatEachErrorProves() {
        let cases: [(Error, UnansweredOrder.Answer)] = [
            (HelperAPIError.notSent, .neverLeft),
            (HelperAPIError.commandRejected(statusCode: 409, code: nil, message: ""), .refusal),
            (HelperAPIError.commandRejected(statusCode: 429, code: nil, message: ""), .refusal),
            (HelperAPIError.notFound(""), .refusal),
            (HelperAPIError.unauthorized, .refusal),
            (HelperAPIError.commandRejected(statusCode: 408, code: nil, message: ""), .nothing),
            (HelperAPIError.commandRejected(statusCode: 500, code: nil, message: ""), .nothing),
            (HelperAPIError.commandRejected(statusCode: 409, code: "COMMAND_CONFLICT", message: ""), .nothing),
            // That name is the computer's own, and never reaches the phone.
            (HelperAPIError.commandRejected(statusCode: 409, code: "IDEMPOTENCY_KEY_REUSED", message: ""), .refusal),
            (HelperAPIError.notSideLink(statusCode: 200), .nothing),
            (HelperAPIError.notSideLink(statusCode: 401), .nothing),
            (HelperAPIError.server(""), .nothing),
            (HelperAPIError.decoding, .nothing),
            (URLError(.timedOut), .nothing),
            (URLError(.cancelled), .nothing),
            (CancellationError(), .nothing),
        ]
        for (error, answer) in cases { XCTAssertEqual(error.asAnswer, answer, "\(error)") }
    }

    /// The first time has no answer. Much later it is sent again, and that time is refused or never leaves. So the first
    /// time still is the last one that can be on its way, and the person does not have to wait all over again.
    func testARefusedTimeStartsNoNewWait() {
        for answer in [UnansweredOrder.Answer.refusal, .neverLeft] {
            let start = Date(timeIntervalSince1970: 1_000_000)
            let (first, second) = (UUID(), UUID())
            var order = order()
            order.leaves(first, at: start)
            order.leaves(second, at: start + 360)
            XCTAssertNil(order.hears(answer, to: second))
            order.hearsOfNoRecord(askedAt: start + 361, isUnderWay: false)
            XCTAssertTrue(order.hasNoRecord, "\(answer)")
        }
        // One that has no answer either does.
        var order = order()
        order.leaves(UUID(), at: Date(timeIntervalSince1970: 1_000_000))
        order.leaves(UUID(), at: Date(timeIntervalSince1970: 1_000_360))
        order.hearsOfNoRecord(askedAt: Date(timeIntervalSince1970: 1_000_361), isUnderWay: false)
        XCTAssertFalse(order.hasNoRecord)
    }

    /// Nowhere does it say that nothing was started when nobody knows that.
    func testTheWordsNeverSayMoreThanIsKnown() {
        let doubts: [Error] = [URLError(.timedOut), HelperAPIError.commandRejected(statusCode: 429, code: nil, message: "Wait a moment")]
        let words = doubts.map(OrderStanding.inDoubt) + [OrderStanding.waiting, .cannotBeAsked, .noRecord].map { $0.words(for: order()) }
        for text in words {
            XCTAssertFalse(text.localizedCaseInsensitiveContains("nothing was started") || text.contains("did not reach"), text)
        }
        XCTAssertEqual(
            OrderStanding.noRecord.words(for: order()),
            "Your computer has no record of this. Look at Test iPhone and in Installed before you start it again."
        )
        XCTAssertTrue(words[1].hasPrefix("Wait a moment. But your computer did not say whether it got this the first time."), words[1])
    }
}
