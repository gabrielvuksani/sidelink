import XCTest
@testable import SidelinkHelper

/// The one thing the phone knows about SideLink on its computer: not reached, answers, or too old. And what every page
/// makes of it.
@MainActor
final class ComputerStateTests: XCTestCase {
    private let computer = StandInComputer()
    private var model: HelperViewModel!

    override func setUp() async throws {
        model = pairedModel(computer)
    }

    override func tearDown() async throws {
        model.invalidate()
        model.clearPairing()
        UserDefaults.standard.removeObject(forKey: LastKnownAutomaticRenewal.key)
    }

    private func config(isOn: Bool) -> StandInComputer.Answer {
        .data(#"{"schedulerEnabled":\#(isOn),"schedulerCheckIntervalMs":1800000,"sourceFeeds":[]}"#)
    }

    private func started(_ call: String, _ times: Int) async throws {
        try await eventually("\(times) of \(call)") { await computer.count(call) >= times }
    }

    // MARK: - What the last questions say

    /// Three questions that end in every way and in every order. The one that was asked last decides whether it answers,
    /// and of those that say how old it is the last one too.
    func testEveryOrderOfThreeQuestions() {
        enum End: CaseIterable { case answers, isNew, isOld, silence }
        let orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]
        for a in End.allCases { for b in End.allCases { for c in End.allCases { for order in orders {
            let ends = [a, b, c]
            var contact = ComputerContact()
            for index in order {
                let turn = UInt64(index + 1)
                switch ends[index] {
                case .answers: contact.hears(turn: turn)
                case .isNew: contact.hears(turn: turn, isTooOld: false)
                case .isOld: contact.hears(turn: turn, isTooOld: true)
                case .silence: contact.hearsNothing(turn: turn)
                }
            }
            let isOld = ends.last { $0 == .isNew || $0 == .isOld } == .isOld
            let expected: ComputerState = c == .silence ? .notReached : isOld ? .tooOld : .answers
            XCTAssertEqual(contact.state, expected, "\(ends) ending in the order \(order)")
        } } } }
        XCTAssertEqual(ComputerContact().state, .notReached, "Nobody has asked yet")
    }

    // MARK: - What the pages say

    func testEachPageGoesByTheOneState() async throws {
        await model.refreshAllSilently()
        XCTAssertEqual(model.computer, .answers)
        model.dailyOperations = nil
        model.dailyOperationsError = nil
        let says: [(ComputerState, settings: String, today: String, below: String, activity: String, install: Bool, canBeAsked: Bool)] = [
            (.notReached, "Out of reach", "Can't reach your computer", "Waiting for your computer", "Out of reach", false, true),
            (.answers, "In reach", "Asking your computer", "Asking your computer", "Activity did not load", false, true),
            (.tooOld, "Update needed", "SideLink there is too old", "", "SideLink there is too old", true, false),
        ]
        XCTAssertEqual(says.map(\.0), ComputerState.allCases)
        model.readings.activity.forget()
        XCTAssertEqual(model.activityNotice.title, "Asking your computer", "Nobody has asked for it yet")
        model.markNotLoaded(.activity, because: "Not now.")
        let order = UnansweredOrder(key: "k", pairingId: "p", work: .renewal(appId: "x"), appName: "App", deviceName: "")
        for (state, settings, today, below, activity, install, canBeAsked) in says {
            model.lastQuestionEnded(state)
            XCTAssertEqual(model.hostConnectionLabel, settings)
            XCTAssertEqual(model.todayNotice.title, today)
            XCTAssertEqual(model.todayOnlyNeedsAnUpdate, state == .tooOld)
            if state != .tooOld { XCTAssertEqual(model.todayMissing.title, below) }
            XCTAssertEqual(model.activityNotice.title, activity)
            XCTAssertEqual(model.installReadinessMessage == HelperViewModel.updateTheComputer, install)
            XCTAssertEqual(model.jobCommandsUnavailableReason?.hasPrefix("Update SideLink"), state == .tooOld)
            guard case .waiting = model.standing(of: order) else { XCTAssertFalse(canBeAsked, "\(state)"); continue }
            XCTAssertTrue(canBeAsked, "\(state)")
        }
    }

    /// Only one that answers can be said to answer, on every page and with everything that can be there already.
    func testNoPageSaysThatItAnswersWhenItDoesNot() async throws {
        for knowsToday in [true, false] { for hasFailed in [true, false] { for state in ComputerState.allCases {
            await model.refreshAllSilently()
            if !knowsToday { model.dailyOperations = nil }
            model.dailyOperationsError = hasFailed ? "Could not load Today." : nil
            model.lastQuestionEnded(state)
            let what = "\(state), knows Today: \(knowsToday), failed: \(hasFailed)"
            // What is missing in Today only stands there while there is nothing else, and not with an older computer.
            let below = knowsToday || state == .tooOld ? [] : [model.todayMissing.title, model.todayMissing.detail]
            let said = [model.todayNotice, model.activityNotice].flatMap { [$0.title, $0.detail] } + below + [model.beforeAnythingCanChange]
            let answers = said.contains { $0.hasPrefix("Your computer answer") }
            let isAway = said.contains { $0.contains("each your computer") || $0.contains("same network") || $0.contains("Out of reach") || $0.contains("does not answer") || $0.contains("has to answer") }
            XCTAssertEqual(model.problemImage.contains("wifi"), state == .notReached, what)
            if state == .notReached { XCTAssertFalse(answers, "\(what): \(said)") } else { XCTAssertFalse(isAway, "\(what): \(said)") }
        } } }
    }

    /// It did not answer, and then it answers something else. What was read before that is from before all the same.
    func testNothingIsUpToDateAgainBecauseSomethingElseWasAnswered() async throws {
        await computer.answer("GET jobs", .data("[\(StandInComputer.job("job-1", "completed"))]"))
        await model.refreshAllSilently()
        let job = try XCTUnwrap(model.operationJobsById["job-1"])
        let identity = try XCTUnwrap(model.currentPairingIdentity())
        func check(_ isCurrent: Bool, _ what: String) {
            XCTAssertEqual(model.hasCurrentDailyOperationsAuthority(), isCurrent, what)
            XCTAssertEqual(model.hasCurrentActivitySnapshot, isCurrent, what)
            XCTAssertEqual(model.activityAuthorityState(for: job), isCurrent ? .current : .lastKnown, what)
        }
        check(true, "All of it is loaded")
        await computer.goAway()
        _ = await model.readAccounts(for: identity)
        check(false, "It is away")
        await computer.comeBack()
        _ = await model.readAccounts(for: identity)
        XCTAssertEqual(model.computer, .answers)
        check(false, "Only the accounts are from now")
        await model.refreshOperationActivity()
        XCTAssertTrue(model.hasCurrentActivitySnapshot)
        XCTAssertEqual(model.activityAuthorityState(for: job), .current)
        XCTAssertFalse(model.hasCurrentDailyOperationsAuthority(), "Nobody has asked for Today")
        await model.refreshDailyOperations()
        XCTAssertTrue(model.hasCurrentDailyOperationsAuthority())
    }

    /// The task that somebody follows is asked for again and again, and that it answers counts for its buttons too.
    func testAnAnswerAboutATaskIsAnAnswer() async throws {
        await computer.answer("GET jobs", .data("[\(StandInComputer.job("job-1", "completed"))]"))
        await computer.answer("GET jobs/job-1", .data(StandInComputer.job("job-1", "completed")))
        await computer.answer("GET jobs/job-1/logs", .data("[]"))
        await model.refreshAllSilently()
        model.lastQuestionEnded(.notReached)
        XCTAssertNotNil(model.jobCommandsUnavailableReason)
        await model.openDailyOperation(jobId: "job-1")
        XCTAssertEqual(model.computer, .answers)
        XCTAssertNil(model.jobCommandsUnavailableReason)
        XCTAssertNil(model.presentedActivityCommandDisabledReason)
    }

    /// A task that came with the full look has its time, and so has the list.
    func testTheFullLookReadsActivityToo() async throws {
        await computer.answer("GET jobs", .data("[\(StandInComputer.job("job-1", "completed"))]"))
        await model.refreshAllSilently()
        XCTAssertNotNil(model.activityLastSyncedAt)
        XCTAssertEqual(model.activityNotice.title, "Up to date")
        await computer.goAway()
        await model.refreshAllSilently()
        guard case .at = model.activityNotice.checked else { return XCTFail("\(model.activityNotice)") }
        await computer.comeBack()
        await computer.answer("GET jobs", .refusal(400, "Not now."))
        await model.refreshAllSilently()
        XCTAssertEqual(model.activityError, "Not now. This is what it knew last.")
    }

    /// A 404 can also be about a thing that is gone. That says nothing about how old the computer is.
    func testOnlyAMissingAddressSaysThatItIsTooOld() async throws {
        for (status, code, isMissing) in [(200, nil, false), (404, nil, true), (404, "UNKNOWN_ADDRESS", true), (404, "NOT_FOUND", nil), (400, nil, nil), (500, nil, nil)] as [(Int, String?, Bool?)] {
            XCTAssertEqual(NewerAddresses.isMissing(status: status, code: code), isMissing, "\(status) \(code ?? "")")
        }
        await computer.answer("GET accounts", .data("[\(StandInComputer.account("one"))]"))
        await model.refreshAllSilently()
        await computer.answerAs((404, #"{"ok":false,"code":"NOT_FOUND","error":"This Apple Account is gone."}"#))
        await model.askToRemove(try XCTUnwrap(model.accounts.first))
        XCTAssertEqual(model.computer, .answers)
        await computer.answerAs(nil)
    }

    func testAskingAboutAnOrderHearsWhenNobodyAnswers() async throws {
        await model.refreshAllSilently()
        let pairing = try XCTUnwrap(model.currentPairingIdentity()?.id)
        _ = try? await UnansweredOrders.send(UnansweredOrder(key: "k", pairingId: pairing, work: .renewal(appId: "x"), appName: "App", deviceName: "")) { _ in throw URLError(.badServerResponse) }
        await computer.goAway()
        await model.lookForUnansweredOrders()
        XCTAssertEqual(model.computer, .notReached)
        UserDefaults.standard.removeObject(forKey: UnansweredOrders.storageKey)
    }

    func testALateAnswerDoesNotCountAsTheLastOne() async throws {
        let identity = try XCTUnwrap(model.currentPairingIdentity())
        await computer.hold("GET accounts")
        let late = Task { await model.readAccounts(for: identity) }
        try await started("GET accounts", 1)
        await computer.answer("GET today", .lost)
        await model.refreshDailyOperations()
        await computer.release("GET accounts")
        _ = await late.value
        XCTAssertEqual(model.computer, .notReached)
        XCTAssertNil(model.hostLastReachedAt)
    }

    /// Above Install and beside Cancel it says why, and not to wait for a computer that has answered already.
    func testWhatIsMissingSaysWhy() async throws {
        await computer.answer("GET accounts", .refusal(400, "Not now."))
        await computer.answer("GET today", .refusal(400, "Not today."))
        await model.refreshAllSilently()
        await model.refreshDailyOperations()
        XCTAssertEqual(model.installReadinessMessage, "Not now.")
        XCTAssertEqual(model.jobCommandsUnavailableReason, "Not today.")
        model.lastQuestionEnded(.notReached)
        for words in [model.installReadinessMessage, model.jobCommandsUnavailableReason] {
            XCTAssertTrue(words?.hasPrefix("Waiting for your computer to answer.") == true, words ?? "none")
        }
    }

    // MARK: - Too old, away, and updated

    func testALateFailureOfAnEarlierQuestionSaysNothingAboutNow() async throws {
        await model.refreshAllSilently()
        await computer.hold("GET jobs")
        let activity = Task { await model.refreshOperationActivity() }
        try await started("GET jobs", 2)
        await computer.answer("GET config", config(isOn: false))
        let look = Task { await model.refreshAllSilently() }
        try await eventually("it knows the setting") { model.automaticRenewal == false }
        await computer.answerHeld(2, of: "GET jobs", .lost)
        await activity.value
        XCTAssertEqual(model.computer, .answers, "It has answered something that was asked for later")
        XCTAssertNil(model.automaticRenewalDoubt, "And said how the setting is")
        await computer.release("GET jobs")
        await look.value
    }

    /// A task did not come. The list that was asked for after it did, and says how the task is.
    func testALateFailureOfATaskLeavesALaterListAlone() async throws {
        await computer.answer("GET jobs", .data("[\(StandInComputer.job("job-1", "completed"))]"))
        await model.refreshOperationActivity()
        await computer.hold("GET jobs/job-1")
        let opening = Task { await model.openDailyOperation(jobId: "job-1") }
        try await started("GET jobs/job-1", 1)
        await computer.hold("GET jobs")
        let activity = Task { await model.refreshOperationActivity() }
        try await started("GET jobs", 2)
        await computer.answerHeld(1, of: "GET jobs/job-1", .lost)
        await opening.value
        await computer.answerHeld(2, of: "GET jobs", .data("[\(StandInComputer.job("job-1", "completed"))]"))
        await activity.value
        XCTAssertEqual(model.activityAuthorityState(for: try XCTUnwrap(model.operationJobsById["job-1"])), .current)
    }

    /// Today was asked for again while a full look waited for something else, which then failed.
    func testALookThatFailsTakesNothingAwayFromALaterToday() async throws {
        await computer.hold("GET ipas")
        let look = Task { await model.refreshAllSilently() }
        try await started("GET ipas", 1)
        await model.refreshDailyOperations()
        XCTAssertFalse(model.dailyOperationsAreStale)
        await computer.answerHeld(1, of: "GET ipas", .refusal(400, "Not now."))
        await look.value
        XCTAssertNil(model.dailyOperationsError)
        XCTAssertFalse(model.dailyOperationsAreStale)
        await computer.release("GET ipas")
    }

    /// A no of SideLink is an answer. Only that one list did not come.
    func testARefusalIsNoSilence() async throws {
        await model.refreshAllSilently()
        await computer.answer("GET today", .refusal(400, "Not now."))
        await model.refreshDailyOperations()
        XCTAssertEqual(model.computer, .answers)
        XCTAssertEqual(model.dailyOperationsError, "Not now. This is what it knew last.")
        await computer.answer("GET today", .lost)
        await model.refreshDailyOperations()
        XCTAssertEqual(model.computer, .notReached)
        XCTAssertEqual(model.dailyOperationsError, "SideLink could not reach your computer. This is what it knew last.")
    }

    // MARK: - Leaving a page

    func testLeavingAPageIsNoFailure() async throws {
        await model.refreshAllSilently()
        await model.refreshOperationActivity()
        XCTAssertTrue(model.hasCurrentActivitySnapshot)
        let pages: [(String, @MainActor (HelperViewModel) async -> Void)] = [
            ("GET jobs", { await $0.refreshOperationActivity() }),
            ("GET today", { _ = await $0.refreshDailyOperations() }),
            ("GET status", { await $0.refreshAll() }),
        ]
        for (call, open) in pages {
            let before = await computer.count(call)
            await computer.hold(call)
            let page = Task { await open(model) }
            try await started(call, before + 1)
            page.cancel()
            await computer.answerHeld(before + 1, of: call, .lost)
            await page.value
            await computer.release(call)
            XCTAssertEqual(model.computer, .answers, call)
            XCTAssertNil(model.activityError, call)
            XCTAssertNil(model.dailyOperationsError, call)
            XCTAssertNil(model.loadProblem, call)
            XCTAssertNil(model.automaticRenewalDoubt, call)
            XCTAssertTrue(model.hasCurrentActivitySnapshot, call)
        }
    }

    /// Only a look that works takes back why the last one did not.
    func testALookThatWasLeftTakesNoProblemAway() async throws {
        await computer.answer("GET devices", .refusal(400, "Not now."))
        await model.refreshAll()
        XCTAssertEqual(model.loadProblem, "Not now.")

        await computer.hold("GET devices")
        let look = Task { await model.refreshAll() }
        try await started("GET devices", 2)
        look.cancel()
        await computer.answerHeld(2, of: "GET devices", .lost)
        await look.value
        XCTAssertEqual(model.loadProblem, "Not now.")
        await computer.release("GET devices")
    }

    /// A page looks, and somebody presses something that needs a look afterwards. That one waits for the first, and the
    /// page is left.
    func testALookThatWaitsDoesNotEndWithThePageBeforeIt() async throws {
        await computer.answer("GET accounts", .data("[\(StandInComputer.account("one"))]"))
        await computer.hold("GET status")
        let page = Task { await model.refreshAll() }
        try await started("GET status", 1)
        await model.refreshAllSilently()
        page.cancel()
        await computer.release("GET status")
        await page.value
        try await eventually("the one that waited has looked") { model.loadState(.apps) == .loaded }
        XCTAssertEqual(model.accounts.map(\.id), ["one"])
        XCTAssertEqual(model.computer, .answers)
    }

    /// The same, and the page is left while the second one runs already.
    func testALookThatWaitedGoesOnWhenThePageIsLeftInTheMiddleOfIt() async throws {
        await computer.hold("GET status")
        let page = Task { await model.refreshAll() }
        try await started("GET status", 1)
        await model.refreshAllSilently()
        await computer.answerHeld(1, of: "GET status", .refusal(400, "Not now."))
        try await started("GET status", 2)
        XCTAssertFalse(model.isLooking, "Nobody asked for this one")
        page.cancel()
        await computer.release("GET status")
        try await eventually("it has looked at everything") { model.loadState(.apps) == .loaded && model.loadState(.renewals) == .loaded }
        await page.value
        // And the next one can begin.
        let before = await computer.count("GET status")
        await model.refreshAll()
        let after = await computer.count("GET status")
        XCTAssertEqual(after, before + 1)
    }

    /// The first look at Activity failed while a second one was under way, and that one was left. Somebody has to say it.
    func testAFailureThatWaitedIsSaidWhenTheLaterLookIsLeft() async throws {
        await computer.answer("GET jobs", .data("[\(StandInComputer.job("job-1", "completed"))]"))
        await model.refreshOperationActivity()
        let job = try XCTUnwrap(model.operationJobsById["job-1"])
        XCTAssertEqual(model.activityAuthorityState(for: job), .current)

        // Also when the computer said no. Then it answers, and only this failure says that the task is from before.
        for (failure, why, state) in [(.lost, "SideLink could not reach your computer.", .notReached), (.refusal(400, "Not now."), "Not now.", .answers)] as [(StandInComputer.Answer, String, ComputerState)] {
            await model.refreshOperationActivity()
            XCTAssertEqual(model.activityAuthorityState(for: job), .current)
            let before = await computer.count("GET jobs")
            await computer.hold("GET jobs")
            let first = Task { await model.refreshOperationActivity() }
            try await started("GET jobs", before + 1)
            let second = Task { await model.refreshOperationActivity() }
            try await started("GET jobs", before + 2)
            await computer.answerHeld(before + 1, of: "GET jobs", failure)
            await first.value
            XCTAssertNil(model.activityError, "The second one can still say more")
            second.cancel()
            await computer.answerHeld(before + 2, of: "GET jobs", .lost)
            await second.value
            XCTAssertEqual(model.activityError, "\(why) This is what it knew last.")
            XCTAssertEqual(model.activityAuthorityState(for: job), .lastKnown, why)
            XCTAssertEqual(model.computer, state)
            await computer.release("GET jobs")
        }
    }

    func testALookThatWasLeftPassesOnTheFailureBeforeIt() async throws {
        await computer.hold("GET accounts")
        let identity = try XCTUnwrap(model.currentPairingIdentity())
        let first = Task { await model.readAccounts(for: identity) }
        try await started("GET accounts", 1)
        let look = Task { await model.refreshAll() }
        try await started("GET accounts", 2)
        await computer.answerHeld(1, of: "GET accounts", .lost)
        let ended = await first.value
        XCTAssertEqual(ended, .overtaken)
        look.cancel()
        await computer.answerHeld(2, of: "GET accounts", .lost)
        await look.value
        XCTAssertEqual(model.loadProblem, "SideLink could not reach your computer.")
        XCTAssertEqual(model.loadState(.accounts), .failed("SideLink could not reach your computer."))
    }

    func testAPressHearsItsOwnFailureAlsoWhileSomethingLaterIsUnderWay() async throws {
        await computer.answer("GET auto-refresh-states", .data("[\(StandInComputer.renewal("x"))]"))
        await model.refreshAllSilently()
        let app = try decoded(InstalledAppDTO.self, StandInComputer.app("x", on: "a"))
        await computer.hold("GET auto-refresh-states")
        let press = Task { await model.stillNeedsSignIn(app) }
        try await started("GET auto-refresh-states", 2)
        let identity = try XCTUnwrap(model.currentPairingIdentity())
        let later = Task { await model.readRenewals(for: identity) }
        try await started("GET auto-refresh-states", 3)
        await computer.answerHeld(2, of: "GET auto-refresh-states", .lost)
        let mustSignIn = await press.value
        XCTAssertFalse(mustSignIn)
        XCTAssertNil(model.toastMessage, "Nobody knows that somebody is signed in")
        XCTAssertNotNil(model.errorMessage)
        await computer.release("GET auto-refresh-states")
        _ = await later.value
    }

    /// Another look began after this one and ended first. What this one then hears counts, and nothing else does.
    func testOnlyItsOwnLookSaysThatSomebodyIsSignedIn() async throws {
        let app = try decoded(InstalledAppDTO.self, StandInComputer.app("x", on: "a"))
        let waits = StandInComputer.renewal("x").replacingOccurrences(of: #""refreshInProgress":false"#, with: #""refreshInProgress":false,"waitsFor":"sign-in""#)
        let call = "GET auto-refresh-states", saysSignedIn = "You are signed in again already. Renew the app now."
        let isWaiting = StandInComputer.Answer.data("[\(waits)]"), isSignedIn = StandInComputer.Answer.data("[\(StandInComputer.renewal("x"))]")
        for (later, answer, mustSignIn, toast) in [
            (.lost, .lost, false, nil), (.lost, isWaiting, true, nil), (.lost, isSignedIn, false, saysSignedIn),
            (isSignedIn, .lost, false, nil), (isSignedIn, isWaiting, true, nil), (isSignedIn, isSignedIn, false, saysSignedIn), (isWaiting, isSignedIn, true, nil),
        ] as [(StandInComputer.Answer, StandInComputer.Answer, Bool, String?)] {
            model.toastMessage = nil
            let before = await computer.count(call)
            await computer.hold(call)
            let press = Task { await model.stillNeedsSignIn(app) }
            try await started(call, before + 1)
            let identity = try XCTUnwrap(model.currentPairingIdentity())
            let other = Task { await model.readRenewals(for: identity) }
            try await started(call, before + 2)
            await computer.answerHeld(before + 2, of: call, later)
            _ = await other.value
            await computer.answerHeld(before + 1, of: call, answer)
            let said = await press.value
            let what = "\(later), then \(answer)"
            XCTAssertEqual(said, mustSignIn, what)
            XCTAssertEqual(model.toastMessage, toast, what)
            XCTAssertEqual(model.errorMessage != nil, !mustSignIn && toast == nil, what)
            await computer.release(call)
        }
    }

    // MARK: - The switch for automatic renewal

    /// Every change, every word of the computer about the setting, and every state. Grey is exactly where words stand.
    func testTheSwitchIsNeverGreyWithoutAWord() async throws {
        let changes: [ActivityMutationDisposition?] = [nil, .submitting, .accepted, .outcomeUnknown]
        for change in changes { for isKnown in [true, false] { for state in ComputerState.allCases {
            await model.refreshAllSilently()
            model.automaticRenewalChange = change
            if !isKnown { model.readings.config.missed("Not now.", since: ReadClock.tick()) }
            let turn = ReadClock.tick()
            switch state {
            // Right after the look, so the setting keeps what the look said.
            case .notReached: model.lastQuestionEnded(.notReached)
            case .answers: model.computerAnswered(turn, isTooOld: false)
            case .tooOld: model.computerAnswered(turn, isTooOld: true)
            }
            let what = "\(String(describing: change)), known: \(isKnown), \(state)"
            let canBeUsed = change == nil && isKnown && state == .answers
            XCTAssertEqual(model.automaticRenewalDoubt == nil, canBeUsed, what)
            if let doubt = model.automaticRenewalDoubt {
                XCTAssertFalse(doubt.label.isEmpty || doubt.words.isEmpty, what)
                XCTAssertEqual(doubt.words.contains("too old"), state == .tooOld, what)
            }
        } } }
        model.automaticRenewalChange = nil
    }

    /// The change is through and the phone looks how it is now. In that moment the live connection drops.
    func testALostConnectionDuringTheLookLeavesNoChangeInDoubt() async throws {
        let stream = LifecycleSSEStream()
        model = pairedModel(computer, stream: stream)
        await computer.answer("GET config", config(isOn: true))
        await model.refreshAllSilently()
        await computer.answer("POST automatic-renewal", .data(#"{"enabled":false}"#))
        await computer.hold("GET config")
        let press = Task { await model.setAutomaticRenewal(false) }
        try await started("GET config", 2)
        XCTAssertEqual(model.automaticRenewalDoubt?.words, "Your computer got this. SideLink checks how it is now.")
        stream.emitFailure(connectionID: try XCTUnwrap(stream.connectionIDs().last))
        try await eventually("the connection is lost") { model.computer == .notReached }
        await computer.answerHeld(2, of: "GET config", config(isOn: false))
        await press.value
        XCTAssertNil(model.automaticRenewalChange)
        XCTAssertEqual(model.automaticRenewal, false)
        XCTAssertEqual(model.automaticRenewalDoubt?.words, "SideLink cannot reach your computer. You can change this when it answers.")
        await computer.release("GET config")
        await computer.answer("GET config", config(isOn: false))
        await model.refreshAllSilently()
        XCTAssertNil(model.automaticRenewalDoubt)
    }

    // MARK: - What never left

    /// Whoever pressed has left before it was sent. So nothing is in doubt, and the buttons work again.
    func testWhatNeverLeftLocksNothing() async throws {
        await computer.answer("GET jobs", .data("[\(StandInComputer.job("job-1", "queued"))]"))
        await model.refreshAllSilently()
        for _ in 1 ... 20 {
            let presses = [
                Task { await model.setAutomaticRenewal(false) },
                Task { await model.cancelDailyOperation(jobId: "job-1", expectedRevision: 1, expectedUpdatedAt: "2026-07-20T12:01:00.000Z") },
            ]
            for press in presses { press.cancel() }
            for press in presses { await press.value }
            XCTAssertNil(model.automaticRenewalDoubt)
            XCTAssertNil(model.activityMutationSuspensions["job-1"])
        }
        let sent = [await computer.count("POST automatic-renewal"), await computer.count("POST jobs/job-1/commands/cancel")]
        XCTAssertEqual(sent, [0, 0])
    }
}
