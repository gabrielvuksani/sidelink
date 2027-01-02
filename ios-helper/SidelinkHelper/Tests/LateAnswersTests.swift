import XCTest
@testable import SidelinkHelper

/// Answers of the computer that come late or in the wrong order.
@MainActor
final class LateAnswersTests: XCTestCase {
    private let computer = StandInComputer()
    private var model: HelperViewModel!

    override func setUp() async throws {
        model = pairedModel(computer)
    }

    override func tearDown() async throws {
        model.clearPairing()
        UserDefaults.standard.removeObject(forKey: LastKnownAutomaticRenewal.key)
    }

    private func config(isOn: Bool) -> StandInComputer.Answer {
        .data(#"{"schedulerEnabled":\#(isOn),"schedulerCheckIntervalMs":1800000,"sourceFeeds":[]}"#)
    }

    private static func line(_ id: String, _ level: String) -> String {
        #"{"id":"\#(id)","level":"\#(level)","code":"MADE_UP","message":"\#(id)","at":"2026-07-20T12:00:00.000Z"}"#
    }

    private static func appId(_ id: String) -> String {
        #"{"id":"\#(id)","accountId":"one","teamId":"T","bundleId":"com.example.\#(id)","name":"\#(id)","originalBundleId":"com.example.\#(id)","createdAt":"","inUse":false}"#
    }

    private func started(_ call: String, _ times: Int) async throws {
        try await eventually("\(times) of \(call)") { await computer.count(call) >= times }
    }

    // MARK: - Lists and what is done meanwhile

    func testAnOldRefreshDoesNotHideANewFile() async throws {
        await computer.answer("POST ipas/import-url", .data(StandInComputer.file("new")))
        await computer.hold("GET ipas")
        let refresh = Task { await model.refreshAllSilently() }
        try await started("GET ipas", 1)

        model.importURL = "https://example.com/new.ipa"
        await model.importFromLink()?.value
        XCTAssertEqual(model.ipas.first?.id, "new")
        await computer.answerHeld(1, of: "GET ipas", .data("[\(StandInComputer.file("old"))]"))
        await refresh.value
        XCTAssertEqual(model.ipas.map(\.id), ["new", "old"])
        XCTAssertEqual(model.loadState(.files), .loaded)

        // The next look knows better.
        await computer.release("GET ipas")
        await computer.answer("GET ipas", .data("[\(StandInComputer.file("old"))]"))
        await model.refreshAllSilently()
        XCTAssertEqual(model.ipas.map(\.id), ["old"])
    }

    func testAnOldRefreshDoesNotHideANewAccount() async throws {
        await computer.answer("GET accounts", .data("[\(StandInComputer.account("one", status: "session_expired"))]"))
        await computer.hold("GET accounts")
        let refresh = Task { await model.refreshAllSilently() }
        try await started("GET accounts", 1)
        // What a sign-in does when it is done.
        model.accounts = [try decoded(AccountDTO.self, StandInComputer.account("two"))]
        await computer.release("GET accounts")
        await refresh.value
        XCTAssertEqual(Set(model.accounts.map(\.id)), ["one", "two"])
    }

    func testAnOldRefreshDoesNotBringBackARemovedApp() async throws {
        let apps = "[\(StandInComputer.app("x", on: "a")),\(StandInComputer.app("y", on: "a"))]"
        await computer.answer("GET apps", .data(apps))
        await model.refreshAllSilently()
        await computer.hold("GET apps")
        let refresh = Task { await model.refreshAllSilently() }
        try await started("GET apps", 2)
        await computer.answer("DELETE apps/x", .data("null"))
        let removal = Task { await model.deleteInstalledApp("x") }
        try await eventually("x is gone") { model.installedApps.map(\.id) == ["y"] }
        await computer.answerHeld(2, of: "GET apps", .data(apps))
        try await started("GET apps", 3)
        XCTAssertEqual(model.installedApps.map(\.id), ["y"])
        await computer.answer("GET apps", .data("[\(StandInComputer.app("y", on: "a"))]"))
        await computer.release("GET apps")
        await refresh.value
        await removal.value
        XCTAssertEqual(model.installedApps.map(\.id), ["y"])
    }

    func testCertificatesAndTrustedSourcesGoByTheLaterRead() async throws {
        func certificate(_ id: String) -> String {
            #"[{"id":"\#(id)","accountId":"one","teamId":"T","serialNumber":"1","commonName":"","expiresAt":"","createdAt":""}]"#
        }
        func source(_ id: String) -> String { #"[{"id":"\#(id)","name":"\#(id)","url":"https://example.com/\#(id).json"}]"# }
        let things: [(call: String, answer: (String) -> String, read: @MainActor () async -> Void, has: @MainActor (String) -> Bool)] = [
            ("GET certificates", certificate, { await self.model.loadCertificates() }, { id in self.model.certificates.contains { $0.id == id } }),
            ("GET trusted-sources", source, { await self.model.refreshTrustedSources() }, { id in self.model.trustedSources.contains { $0.id == id } }),
        ]
        for (call, answer, read, has) in things {
            await computer.hold(call)
            let first = Task { await read() }
            try await started(call, 1)
            let second = Task { await read() }
            try await started(call, 2)
            await computer.answerHeld(2, of: call, .data(answer("new")))
            await second.value
            await computer.answerHeld(1, of: call, .data(answer("old")))
            await first.value
            XCTAssertTrue(has("new"), call)
            XCTAssertFalse(has("old"), call)
        }
    }

    // MARK: - Logs

    func testTheFilterFromBeforeDoesNotHideTheErrors() async throws {
        await computer.hold("GET logs?limit=200&level=warn")
        await computer.answer("GET logs?limit=200&level=error", .data("[\(Self.line("bad", "error"))]"))
        let warnings = Task { await model.loadHelperLogs(level: "warn") }
        try await started("GET logs", 1)
        await model.loadHelperLogs(level: "error")
        XCTAssertEqual(model.helperLogs.map(\.id), ["bad"])
        await computer.answerHeld(1, of: "GET logs?limit=200&level=warn", .data("[\(Self.line("careful", "warn"))]"))
        await warnings.value
        XCTAssertEqual(model.helperLogs.map(\.id), ["bad"])
        XCTAssertEqual(model.loadState(.logs), .loaded)
    }

    func testTheFilterFromBeforeDoesNotCountAsLoaded() async throws {
        await computer.hold("GET logs?limit=200&level=warn")
        await computer.hold("GET logs?limit=200&level=error")
        let warnings = Task { await model.loadHelperLogs(level: "warn") }
        try await started("GET logs", 1)
        let errors = Task { await model.loadHelperLogs(level: "error") }
        try await started("GET logs", 2)
        await computer.answerHeld(1, of: "GET logs?limit=200&level=warn", .data("[]"))
        await warnings.value
        XCTAssertEqual(model.loadState(.logs), .loading)
        await computer.answerHeld(1, of: "GET logs?limit=200&level=error", .data("[]"))
        await errors.value
        XCTAssertEqual(model.loadState(.logs), .loaded)
    }

    func testALineThatComesDuringAReadStays() async throws {
        let identity = try XCTUnwrap(model.currentPairingIdentity())
        await computer.hold("GET logs")
        let read = Task { await model.loadHelperLogs() }
        try await started("GET logs", 1)
        model.handleSSEEvent(event: "log", data: Self.line("live", "info"), pairingIdentity: identity)
        await computer.answerHeld(1, of: "GET logs", .data("[\(Self.line("old", "info"))]"))
        await read.value
        XCTAssertEqual(model.helperLogs.map(\.id), ["live", "old"])
    }

    // MARK: - Check with Apple

    private let check = "GET app-ids?sync=true&signIn=true"

    func testPullingToRefreshDoesNotLoseWhatAppleSaid() async throws {
        await computer.answer("GET app-ids", .data("[\(Self.appId("saved"))]"))
        await computer.hold(check)
        let press = Task { await model.checkAppIdsWithApple() }
        try await eventually("Apple is asked") { await computer.requests.contains { $0.query == check } }
        await model.loadAppIds()
        XCTAssertEqual(model.appIds.map(\.id), ["saved"])

        let both = "[\(Self.appId("saved")),\(Self.appId("at-apple"))]"
        await computer.answer("GET app-ids", .data(both))
        await computer.answerHeld(1, of: check, .data(both))
        await press.value
        XCTAssertEqual(model.appIds.map(\.id), ["saved", "at-apple"])
        let asked = await computer.requests.filter { $0.query == check }.count
        XCTAssertEqual(asked, 1, "Apple is asked once")
    }

    func testWhatAppleSaidStaysWhenTheNextReadFails() async throws {
        await computer.answer("GET app-ids", .data("[\(Self.appId("saved"))]"))
        await model.loadAppIds()
        await computer.answer(check, .data("[\(Self.appId("saved")),\(Self.appId("at-apple"))]"))
        await computer.answer("GET app-ids", .refusal(400, "Not now."))
        await model.checkAppIdsWithApple()
        XCTAssertEqual(model.appIds.map(\.id), ["saved", "at-apple"])
        XCTAssertEqual(model.loadState(.appIds), .stale("Not now."))
    }

    // MARK: - Automatic renewal

    func testALateReplyOfTheSwitchDoesNotHideANewerSetting() async throws {
        await computer.answer("GET config", config(isOn: false))
        await model.refreshAllSilently()
        await computer.hold("POST automatic-renewal")
        let press = Task { await model.setAutomaticRenewal(true) }
        try await started("POST automatic-renewal", 1)

        // The computer has it, somebody turns it off there, and the phone looks.
        await model.refreshAllSilently()
        XCTAssertEqual(model.automaticRenewal, false)
        XCTAssertEqual(model.automaticRenewalState, .commandSubmitting)

        await computer.answerHeld(1, of: "POST automatic-renewal", .data(#"{"enabled":true}"#))
        await press.value
        XCTAssertEqual(model.automaticRenewal, false)
        XCTAssertEqual(model.automaticRenewalState, .current)
        let pairing = try XCTUnwrap(model.currentPairingIdentity())
        XCTAssertEqual(LastKnownAutomaticRenewal.load(pairingIdentityID: pairing.id), false)
    }

    func testAnOldReadDoesNotUndoTheSwitch() async throws {
        await computer.answer("GET config", config(isOn: false))
        await model.refreshAllSilently()
        await computer.hold("GET config")
        let refresh = Task { await model.refreshAllSilently() }
        try await started("GET config", 2)
        await computer.answer("POST automatic-renewal", .data(#"{"enabled":true}"#))
        let press = Task { await model.setAutomaticRenewal(true) }
        try await started("GET config", 3)
        await computer.answerHeld(3, of: "GET config", config(isOn: true))
        await press.value
        XCTAssertEqual(model.automaticRenewal, true)
        await computer.answerHeld(2, of: "GET config", config(isOn: false))
        await refresh.value
        XCTAssertEqual(model.automaticRenewal, true)
    }

    func testWithoutALookAfterwardsTheSwitchIsNotSure() async throws {
        await computer.answer("GET config", config(isOn: false))
        await model.refreshAllSilently()
        await computer.answer("POST automatic-renewal", .data(#"{"enabled":true}"#))
        await computer.answer("GET config", .refusal(400, "Not now."))
        await model.setAutomaticRenewal(true)
        XCTAssertEqual(model.automaticRenewalState, .commandOutcomeUnknown)
        let pairing = try XCTUnwrap(model.currentPairingIdentity())
        XCTAssertEqual(LastKnownAutomaticRenewal.load(pairingIdentityID: pairing.id), false, "Only what a look said is kept")

        await computer.answer("GET config", config(isOn: true))
        await model.refreshAllSilently()
        XCTAssertEqual(model.automaticRenewal, true)
        XCTAssertEqual(model.automaticRenewalState, .current)
    }

    // MARK: - A failure, and an answer from before it

    func testAnOldAnswerDoesNotTakeAwayANewerFailure() async throws {
        await computer.hold("GET app-ids")
        let first = Task { await model.loadAppIds() }
        try await started("GET app-ids", 1)
        let second = Task { await model.loadAppIds() }
        try await started("GET app-ids", 2)
        await computer.answerHeld(2, of: "GET app-ids", .refusal(400, "Not now."))
        await second.value
        await computer.answerHeld(1, of: "GET app-ids", .data("[\(Self.appId("old"))]"))
        await first.value
        XCTAssertEqual(model.appIds.map(\.id), ["old"])
        XCTAssertEqual(model.loadState(.appIds), .stale("Not now."))
        XCTAssertFalse(model.loadState(.appIds).knows(0))

        await computer.release("GET app-ids")
        await model.loadAppIds()
        XCTAssertEqual(model.loadState(.appIds), .loaded)
    }

    /// A full look that fails did not even ask for the App IDs.
    func testAnOldAnswerDoesNotTakeAwayAFailedLookAtEverything() async throws {
        await computer.hold("GET app-ids")
        let before = Task { await model.loadAppIds() }
        try await started("GET app-ids", 1)
        await computer.answer("GET status", .refusal(400, "Not now."))
        await model.refreshAllSilently()
        await computer.release("GET app-ids")
        await before.value
        XCTAssertEqual(model.loadState(.appIds), .stale("Not now."))
    }

    func testActivityKeepsItsWarningToo() async throws {
        await computer.hold("GET jobs")
        let first = Task { await model.refreshOperationActivity() }
        try await started("GET jobs", 1)
        let second = Task { await model.refreshOperationActivity() }
        try await started("GET jobs", 2)
        await computer.answerHeld(2, of: "GET jobs", .refusal(400, "Not now."))
        await second.value
        XCTAssertNotNil(model.activityError)
        await computer.answerHeld(1, of: "GET jobs", .data("[\(StandInComputer.job("job-1", "completed"))]"))
        await first.value
        XCTAssertEqual(model.operationJobsById.count, 1)
        XCTAssertNotNil(model.activityError)
        XCTAssertFalse(model.hasCurrentActivitySnapshot)
        XCTAssertEqual(model.computer, .answers, "It said no, and that is an answer")
    }

    // MARK: - The switch for automatic renewal

    /// That the computer answers something else says nothing about the switch.
    func testOnlyItsOwnAnswerMakesTheSwitchCurrent() async throws {
        await computer.answer("GET config", config(isOn: true))
        await model.refreshAllSilently()
        XCTAssertEqual(model.automaticRenewalState, .current)

        // Turned off there, and the phone could not read it.
        await computer.answer("GET config", .refusal(400, "Not now."))
        await model.refreshAllSilently()
        await model.refreshOperationActivity()
        XCTAssertEqual(model.computer, .answers)
        XCTAssertEqual(model.automaticRenewal, true, "What it knew last")
        XCTAssertEqual(model.automaticRenewalState, .lastKnown)
        await model.setAutomaticRenewal(false)
        let sent = await computer.count("POST automatic-renewal")
        XCTAssertEqual(sent, 0)
        XCTAssertNotNil(model.errorMessage)

        await computer.answer("GET config", config(isOn: false))
        await model.refreshAllSilently()
        XCTAssertEqual(model.automaticRenewal, false)
        XCTAssertEqual(model.automaticRenewalState, .current)
    }

    func testAfterBeingAwayTheSwitchIsFromBefore() async throws {
        await computer.answer("GET config", config(isOn: true))
        await model.refreshAllSilently()
        await computer.answer("GET jobs", .lost, .data("[]"))
        await model.refreshOperationActivity()
        XCTAssertEqual(model.computer, .notReached)
        await model.refreshOperationActivity()
        XCTAssertEqual(model.computer, .answers)
        XCTAssertEqual(model.automaticRenewalState, .lastKnown)
    }

    /// A press is not lost because the switch is from before. It looks, and sends only what is not so already.
    func testAPressOnAnOldSwitchLooksFirst() async throws {
        for isStillOn in [true, false] {
            await computer.answer("GET config", config(isOn: true))
            await model.refreshAllSilently()
            model.lastQuestionEnded(.notReached)
            model.lastQuestionEnded(.answers)
            XCTAssertEqual(model.automaticRenewalState, .lastKnown)

            await computer.answer("GET config", config(isOn: isStillOn), config(isOn: false))
            await computer.answer("POST automatic-renewal", .data(#"{"enabled":false}"#))
            let before = await computer.count("POST automatic-renewal")
            await model.setAutomaticRenewal(false)
            let after = await computer.count("POST automatic-renewal")
            XCTAssertEqual(after - before, isStillOn ? 1 : 0)
            XCTAssertEqual(model.automaticRenewal, false)
            XCTAssertEqual(model.automaticRenewalState, .current)
        }
    }
}
