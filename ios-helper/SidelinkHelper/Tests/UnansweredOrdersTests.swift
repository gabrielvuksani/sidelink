import XCTest
@testable import SidelinkHelper

/// What was sent and has no answer is kept until it is known what became of it, also after the app was closed.
@MainActor
final class UnansweredOrdersTests: XCTestCase {
    private let computer = StandInComputer()
    private let credentials = LifecyclePairingCredentialStore()
    private var now = Date()
    private var models: [HelperViewModel] = []
    private var model: HelperViewModel!
    private let inDoubt = OrderStanding.inDoubt(URLError(.timedOut))

    override func setUp() async throws {
        UserDefaults.standard.removeObject(forKey: UnansweredOrders.storageKey)
        // All tests of a run are made at its start, which can be minutes ago.
        now = Date()
        await computer.answer("GET accounts", .data("[\(StandInComputer.account("one"))]"))
        await computer.answer("GET devices", .data("[\(StandInComputer.device("a", "Test iPhone"))]"))
        await computer.answer("GET apps", .data("[\(StandInComputer.app("x", on: "a")),\(StandInComputer.app("y", on: "a", status: "deactivated"))]"))
        await computer.answer("POST ipas/import-url", .data(StandInComputer.file("file")))
        for id in ["job-1", "job-2"] {
            await computer.answer("GET jobs/\(id)", .data(StandInComputer.job(id, "completed")))
            await computer.answer("GET jobs/\(id)/logs", .data("[]"))
        }
        model = await openApp()
    }

    override func tearDown() async throws {
        for model in models {
            model.invalidate()
            model.clearPairing()
        }
    }

    /// The app as it opens, each time with what it saved before.
    private func openApp() async -> HelperViewModel {
        let model = HelperViewModel(
            api: APIClient(transport: { [computer] in try await computer.handle($0) }),
            sseClient: LifecycleSSEStream(),
            authorityNow: { [unowned self] in now },
            loadStoredPairingIdentity: credentials.load,
            storePairingIdentity: credentials.store,
            revokeStoredPairingIdentity: credentials.revoke,
            startLongLivedServices: false
        )
        if model.currentPairingIdentity() == nil {
            model.replacePairingIdentity(baseURL: "http://127.0.0.1:4010", token: "test-token")
        }
        models.append(model)
        await model.refreshAll()
        model.setPrimarySigningAccount("one", showConfirmation: false)
        model.selectedDeviceUdid = "a"
        return model
    }

    private func install(_ name: String, in model: HelperViewModel? = nil) async throws {
        let app = #"{"name":"\#(name)","bundleIdentifier":"com.example.\#(name)","downloadURL":"https://example.com/\#(name).ipa?key=secret"}"#
        await (model ?? self.model).installFromSource(try decoded(SourceAppDTO.self, app), sourceName: "Example")
    }

    private func keys(_ call: String = "POST install") async -> [String] { await computer.keys(call).compactMap { $0 } }

    // MARK: - Nothing gets lost

    func testASecondInstallDoesNotLoseTheFirst() async throws {
        await computer.answer("POST install", .lost, .data(StandInComputer.job("job-2", "queued")), .data(StandInComputer.job("job-1", "completed")))
        try await install("A")
        XCTAssertEqual(model.errorMessage, inDoubt)
        try await install("B")
        try await install("A")

        let sent = await keys()
        XCTAssertEqual(sent.count, 3)
        XCTAssertEqual(sent[2], sent[0], "The computer does the same key only once")
        XCTAssertNotEqual(sent[1], sent[0])
        let downloads = await computer.count("POST ipas/import-url")
        XCTAssertEqual(downloads, 2, "The file of A is there already")
        XCTAssertEqual(model.unansweredOrders, [])
    }

    func testClosingTheAppDoesNotLoseIt() async throws {
        await computer.answer("POST install", .lost, .data(StandInComputer.job("job-1", "completed")))
        try await install("A")

        let reopened = await openApp()
        XCTAssertEqual(reopened.unansweredOrders.map(\.appName), ["A"])
        XCTAssertEqual(reopened.unansweredOrders.map(\.deviceName), ["Test iPhone"])
        try await install("A", in: reopened)
        let sent = await keys()
        XCTAssertEqual(sent.count, 2)
        XCTAssertEqual(Set(sent).count, 1)
        XCTAssertEqual(reopened.unansweredOrders, [])
    }

    func testItIsSavedBeforeItIsSent() async throws {
        await computer.hold("POST install")
        let press = Task { try await install("A") }
        try await eventually("it is sent") { await computer.count("POST install") == 1 }
        let pairing = try XCTUnwrap(model.currentPairingIdentity()?.id)
        XCTAssertEqual(UnansweredOrders.of(pairingId: pairing).map(\.appName), ["A"])
        await computer.answerHeld(1, of: "POST install", .data(StandInComputer.job("job-1", "completed")))
        try await press.value
        XCTAssertEqual(UnansweredOrders.of(pairingId: pairing), [])
    }

    func testNoSecretIsKeptWithIt() async throws {
        await computer.answer("POST install", .lost)
        try await install("A")
        let saved = String(decoding: try XCTUnwrap(UserDefaults.standard.data(forKey: UnansweredOrders.storageKey)), as: UTF8.self)
        XCTAssertTrue(saved.contains("Test iPhone"), "Or this looks at the wrong thing")
        for secret in ["test-token", "secret", "example.com", "127.0.0.1"] {
            XCTAssertFalse(saved.contains(secret), secret)
        }
    }

    func testAnotherPairingKnowsNothingOfIt() async throws {
        await computer.answer("POST install", .lost, .data(StandInComputer.job("job-1", "completed")))
        try await install("A")
        model.replacePairingIdentity(baseURL: "http://127.0.0.1:4010", token: "another-token")
        XCTAssertEqual(model.unansweredOrders, [])
        await model.refreshAll()
        model.setPrimarySigningAccount("one", showConfirmation: false)
        try await install("A")
        let sent = await keys()
        XCTAssertEqual(Set(sent).count, 2)
    }

    func testARenewalAndAReactivationAreKeptToo() async throws {
        let presses: [(call: String, press: @MainActor () async -> Void, answer: String)] = [
            ("POST refresh", { await self.model.triggerRefresh(installId: "x") }, #"{"disposition":"accepted","job":\#(StandInComputer.job("job-1", "completed", operation: "refresh"))}"#),
            ("POST apps/y/reactivate", { await self.model.reactivateInstalledApp("y") }, StandInComputer.job("job-1", "completed", operation: "reactivation")),
        ]
        for (call, press, answer) in presses {
            await computer.answer(call, .lost, .data(answer))
            await press()
            XCTAssertEqual(model.unansweredOrders.map(\.deviceName), ["Test iPhone"], call)
            await press()
            let sent = await keys(call)
            XCTAssertEqual(sent.count, 2, call)
            XCTAssertEqual(Set(sent).count, 1, call)
            XCTAssertEqual(model.unansweredOrders, [], call)
        }
    }

    // MARK: - Finding out

    func testTheComputerSaysWhatBecameOfIt() async throws {
        await computer.answer("POST install", .lost, .data(StandInComputer.job("job-2", "queued")))
        try await install("A")
        model.requestInstallConsoleClose()
        await computer.answer("GET jobs/by-key", .data(StandInComputer.job("job-1", "completed", outcome: #""installed""#)))

        let reopened = await openApp()
        XCTAssertEqual(reopened.unansweredOrders, [])
        XCTAssertEqual(reopened.orderNews.map(\.order.appName), ["A"])
        XCTAssertEqual(reopened.orderNews.first?.job.id, "job-1")
        var sent = await computer.count("POST install")
        XCTAssertEqual(sent, 1, "Looking sends nothing again")

        // What was asked for is known, so this is a new wish.
        try await install("A", in: reopened)
        let used = await keys()
        XCTAssertEqual(Set(used).count, 2)
        sent = await computer.count("POST install")
        XCTAssertEqual(sent, 2)
    }

    func testWithItsPageStillOpenThePageGoesOn() async throws {
        await computer.answer("POST install", .lost)
        await computer.answer("GET jobs/by-key", .data(StandInComputer.job("job-1", "completed")))
        try await install("A")
        XCTAssertEqual(model.presentedInstallJob?.id, "job-1")
        XCTAssertNil(model.errorMessage)
        XCTAssertNil(model.installRetry)
        XCTAssertTrue(model.orderNews.isEmpty, "The page says it")
    }

    func testWhatTheComputerDoesNotHaveMayStillBeOnItsWay() async throws {
        await computer.answer("POST install", .lost)
        await computer.answer("GET jobs/by-key", .data("null"))
        try await install("A")
        XCTAssertEqual(model.unansweredOrders.count, 1)
        XCTAssertEqual(model.installRetry, .sameOrder)

        now = now.addingTimeInterval(UnansweredOrder.longestWay + 60)
        await model.refreshAll()
        XCTAssertEqual(model.unansweredOrders.map(\.hasNoRecord), [true])
        XCTAssertEqual(model.errorMessage, "Your computer has no record of this. Look at Test iPhone and in Installed before you start it again.")
        XCTAssertEqual(model.installRetry, .sameOrder, "So one that still arrives does not start twice")

        let reopened = await openApp()
        XCTAssertEqual(reopened.unansweredOrders.map(\.hasNoRecord), [true], "Who comes back reads it too")
        await computer.answer("POST install", .data(StandInComputer.job("job-1", "completed")))
        try await install("A", in: reopened)
        let sent = await keys()
        XCTAssertEqual(sent.count, 2)
        XCTAssertEqual(Set(sent).count, 1)
        XCTAssertEqual(reopened.unansweredOrders, [])
    }

    func testTodayAsksToLookWhenThereIsNoRecord() async throws {
        await computer.answer("POST install", .lost)
        await computer.answer("GET jobs/by-key", .data("null"))
        try await install("A")
        now = now.addingTimeInterval(UnansweredOrder.longestWay + 60)
        let reopened = await openApp()
        let screen = try ScreenReader(TodayTab(model: reopened, onNavigate: { _ in }))
        defer { screen.close() }
        try await screen.settle()
        let said = screen.texts(withButtons: true)
        XCTAssertTrue(said.contains { $0.contains("Install of A") && $0.contains("has no record of this") }, "\(said)")
        XCTAssertFalse(said.contains { $0.contains("nothing was started") }, "\(said)")
        XCTAssertTrue(said.contains("Done"), "\(said)")
    }

    /// The three things that go out with a key.
    private var presses: [(call: String, press: @MainActor (HelperViewModel) async throws -> Void, answer: String)] {
        [
            ("POST install", { try await self.install("A", in: $0) }, StandInComputer.job("job-1", "completed")),
            ("POST refresh", { await $0.triggerRefresh(installId: "x") }, #"{"disposition":"accepted","job":\#(StandInComputer.job("job-1", "completed", operation: "refresh"))}"#),
            ("POST apps/y/reactivate", { await $0.reactivateInstalledApp("y") }, StandInComputer.job("job-1", "completed", operation: "reactivation")),
        ]
    }

    /// The question about the key was asked before it went out again, so its answer says nothing about that.
    func testAnOldEmptyAnswerDoesNotUndoARetry() async throws {
        let (call, press, answer) = presses[1]
        for isTaken in [false, true] {
            await computer.answer("GET jobs/by-key", .data("null"))
            await computer.answer(call, .lost, isTaken ? .data(answer) : .lost)
            try await press(model)
            now = now.addingTimeInterval(UnansweredOrder.longestWay + 60)
            let (asked, sent) = await (computer.count("GET jobs/by-key"), computer.count(call))
            await computer.hold("GET jobs/by-key")
            let look = Task { await model.lookForUnansweredOrders() }
            try await eventually("it asks") { await computer.count("GET jobs/by-key") == asked + 1 }

            let again = Task { try await press(model) }
            try await eventually("it goes out again") { await computer.count(call) == sent + 1 }
            if isTaken {
                try await again.value
            } else {
                try await eventually("it asks again") { await computer.count("GET jobs/by-key") == asked + 2 }
            }
            await computer.answerHeld(asked + 1, of: "GET jobs/by-key", .data("null"))
            await look.value
            XCTAssertEqual(model.unansweredOrders.map(\.hasNoRecord), isTaken ? [] : [false])
            XCTAssertTrue(model.orderNews.isEmpty)

            await computer.release("GET jobs/by-key")
            try await again.value
            let used = await keys(call)
            XCTAssertEqual(used[sent], used[sent - 1])
            model.unansweredOrders.forEach(model.close)
        }
    }

    /// The second request was refused. That says nothing about the first.
    func testARefusalAfterSilenceKeepsTheKey() async throws {
        for (call, press, answer) in presses {
            await computer.answer(call, .late, .refusal(429, "Wait a moment."), .data(answer))
            try await press(model)
            var sent = await keys(call)
            XCTAssertEqual(sent.count, 2, "\(call) goes out again by itself")
            XCTAssertEqual(model.unansweredOrders.count, 1, call)
            XCTAssertEqual(model.errorMessage, OrderStanding.inDoubt(HelperAPIError.commandRejected(statusCode: 429, code: nil, message: "Wait a moment.")), call)

            let reopened = await openApp()
            XCTAssertEqual(reopened.unansweredOrders.count, 1, call)
            try await press(reopened)
            sent = await keys(call)
            XCTAssertEqual(sent.count, 3, call)
            XCTAssertEqual(Set(sent).count, 1, call)
            XCTAssertEqual(reopened.unansweredOrders, [], call)
            model.readUnansweredOrders()
        }
    }

    func testARefusalOfTheNextPressKeepsTheKeyToo() async throws {
        for (call, press, answer) in presses {
            await computer.answer(call, .lost, .refusal(409, "Connect the device first."), .data(answer))
            try await press(model)
            try await press(model)
            XCTAssertEqual(model.unansweredOrders.count, 1, call)
            try await press(model)
            let sent = await keys(call)
            XCTAssertEqual(sent.count, 3, call)
            XCTAssertEqual(Set(sent).count, 1, call)
            XCTAssertEqual(model.unansweredOrders, [], call)
        }
    }

    /// The row was made when the task was found, and the task goes on.
    func testWhatWasFoundSaysHowItGoesNow() async throws {
        func job(_ status: String, _ outcome: String = "null", revision: Int) -> String {
            StandInComputer.job("job-1", status, outcome: outcome).replacingOccurrences(of: #""revision":1"#, with: #""revision":\#(revision)"#)
        }
        for (before, after, words) in [
            (job("waiting_2fa", revision: 1), job("completed", #""installed""#, revision: 2), "Your computer got this. Installed."),
            (job("queued", revision: 3), job("failed", revision: 4), "Your computer got this. The install failed."),
        ] {
            await computer.answer("POST install", .lost)
            try await install("A")
            model.requestInstallConsoleClose()
            await computer.answer("GET jobs/by-key", .data(before))
            await model.lookForUnansweredOrders()
            let news = try XCTUnwrap(model.orderNews.first)
            XCTAssertNotEqual(model.standing(of: news).words(for: news.order), words)

            await computer.answer("GET jobs", .data("[\(after)]"))
            await model.refreshOperationActivity()
            XCTAssertEqual(model.standing(of: news).words(for: news.order), words)
            model.close(news.order)
            await computer.answer("GET jobs/by-key", .refusal(404, "No"))
        }
    }

    // MARK: - Nothing leaves for a pairing that is over

    private var saved: [UnansweredOrder] {
        UserDefaults.standard.data(forKey: UnansweredOrders.storageKey).flatMap { try? JSONDecoder().decode([UnansweredOrder].self, from: $0) } ?? []
    }

    /// Renew looks first whether somebody still has to sign in. The pairing can end while it does.
    func testARenewalDoesNotLeaveAfterDisconnecting() async throws {
        await computer.answer("GET auto-refresh-states", .data("[\(StandInComputer.renewal("x").replacingOccurrences(of: #""isDue":true"#, with: #""isDue":true,"waitsFor":"sign-in""#))]"), .refusal(400, "Not now."))
        await model.refreshAll()
        await model.refreshAll()
        XCTAssertNotNil(model.loadState(.renewals).problem)
        let looks = await computer.count("GET auto-refresh-states")
        await computer.hold("GET auto-refresh-states")
        let press = Task { await model.triggerRefresh(installId: "x") }
        try await eventually("it looks first") { await computer.count("GET auto-refresh-states") == looks + 1 }
        model.clearPairing()
        await computer.release("GET auto-refresh-states")
        await press.value
        let sent = await computer.count("POST refresh")
        XCTAssertEqual(sent, 0)
        XCTAssertEqual(saved, [])
    }

    func testItDoesNotGoOutAgainAfterDisconnecting() async throws {
        let (call, press, _) = presses[1]
        await computer.answer(call, .late)
        let pressed = Task { try await press(model) }
        try await eventually("it is sent") { await computer.count(call) == 1 }
        try await eventually("nobody answered") { self.saved.count == 1 }
        model.clearPairing()
        try await pressed.value
        let sent = await computer.count(call)
        XCTAssertEqual(sent, 1)
        XCTAssertEqual(saved, [])
        XCTAssertNil(model.errorMessage)
    }

    /// Every press looks at Today first when what is known is too old.
    func testNoPressLeavesAfterDisconnecting() async throws {
        let others: [(String, @MainActor (HelperViewModel) async throws -> Void)] = [
            ("Renew All", { await $0.refreshAllApps() }),
            ("Deactivate", { await $0.deactivateInstalledApp("x") }),
            ("Stop Tracking", { await $0.deleteInstalledApp("x") }),
            ("Delete App ID", { await $0.deleteAppId("i") }),
            ("Check with Apple", { await $0.checkAppIdsWithApple() }),
            ("the switch", { await $0.setAutomaticRenewal(false) }),
            ("Add Source", { $0.sourceURLInput = "https://example.com/source.json"; await $0.addCustomSource() }),
            ("Import", { $0.importURL = "https://example.com/app.ipa"; await $0.importFromLink()?.value }),
        ]
        for (what, press) in presses.map({ ($0.call, $0.press) }) + others {
            let model = await openApp()
            now = now.addingTimeInterval(6 * 60)
            let (looks, before) = await (computer.count("GET today"), computer.requests.count)
            await computer.hold("GET today")
            let pressed = Task { try await press(model) }
            try await eventually("\(what) looks first") { await computer.count("GET today") == looks + 1 }
            model.clearPairing()
            await computer.release("GET today")
            try await pressed.value
            let sent = await computer.requests.dropFirst(before).filter { !$0.call.hasPrefix("GET") || $0.query.contains("sync=true") }
            XCTAssertEqual(sent.map(\.call), [], what)
            XCTAssertEqual(saved, [], what)
        }
    }

    func testAnOlderComputerCannotSay() async throws {
        await computer.answer("POST install", .lost)
        try await install("A")
        XCTAssertEqual(model.computer, .tooOld)
        XCTAssertEqual(model.unansweredOrders.count, 1)
        model.close(try XCTUnwrap(model.unansweredOrders.first))
        XCTAssertEqual(model.unansweredOrders, [])
    }

    // MARK: - Refused

    func testARefusedInstallGetsTheFileAgain() async throws {
        let again: [(String, @MainActor () async throws -> Void)] = [
            ("the page of the app", { try await self.install("A") }),
            ("Retry Install", { await self.model.retryLastInstall() }),
        ]
        for (what, press) in again {
            let (sentBefore, downloadsBefore) = await (computer.count("POST install"), computer.count("POST ipas/import-url"))
            await computer.answer("POST install", .refusal(409, "Connect the device first."), .data(StandInComputer.job("job-1", "completed")))
            try await install("A")
            XCTAssertEqual(model.errorMessage, "Connect the device first.", what)
            XCTAssertEqual(model.unansweredOrders, [], what)
            try await press()
            let sent = await keys()
            XCTAssertEqual(sent.count, sentBefore + 2, what)
            XCTAssertNotEqual(sent[sentBefore], sent[sentBefore + 1], what)
            let downloads = await computer.count("POST ipas/import-url")
            XCTAssertEqual(downloads, downloadsBefore + 2, what)
        }
    }

    func testAnErrorOfTheComputerIsNoRefusal() async throws {
        await computer.answer("POST install", .refusal(500, "Something went wrong."), .refusal(500, "Something went wrong."), .refusal(500, "Something went wrong."), .data(StandInComputer.job("job-1", "completed")))
        try await install("A")
        XCTAssertEqual(model.unansweredOrders.count, 1)
        await model.retryLastInstall()
        let sent = await keys()
        XCTAssertEqual(Set(sent).count, 1)
    }

    // MARK: - Retry Install

    private func startAndWaitForACode() async throws {
        await computer.answer("POST install", .data(StandInComputer.job("job-1", "waiting_2fa")))
        await computer.answer("GET jobs/job-1", .data(StandInComputer.job("job-1", "waiting_2fa")))
        try await install("A")
        XCTAssertEqual(model.presentedInstallJob?.status, "waiting_2fa")
    }

    func testALostCodeOffersNoSecondInstall() async throws {
        try await startAndWaitForACode()
        await computer.answer("POST jobs/job-1/commands/2fa", .lost)
        model.activeInstall2FACode = "123456"
        await model.submitActiveInstall2FA(renderedJob: try XCTUnwrap(model.presentedInstallJob))
        XCTAssertNotNil(model.errorMessage)
        XCTAssertNil(model.installRetry)
        let screen = try ScreenReader(InstallConsoleSheet(model: model))
        defer { screen.close() }
        try await screen.settle()
        XCTAssertFalse(screen.texts(withButtons: true).contains("Retry Install"), "\(screen.texts(withButtons: true))")
        await model.retryLastInstall()
        let sent = await computer.count("POST install")
        XCTAssertEqual(sent, 1)
    }

    func testThePageDoesNotCallItStopped() async throws {
        await computer.answer("POST install", .lost)
        try await install("A")
        let screen = try ScreenReader(InstallConsoleSheet(model: model))
        defer { screen.close() }
        try await screen.settle()
        let said = screen.texts(withButtons: true)
        XCTAssertTrue(said.contains { $0.contains("Not confirmed") } && said.contains("Retry Install"), "\(said)")
        XCTAssertFalse(said.contains { $0.contains("Stopped") }, "\(said)")
    }

    /// What somebody sees who comes back.
    func testTodaySaysWhatIsNotKnown() async throws {
        await computer.answer("POST install", .lost)
        try await install("A")
        let reopened = await openApp()
        func said() async throws -> [String] {
            let screen = try ScreenReader(TodayTab(model: reopened, onNavigate: { _ in }))
            defer { screen.close() }
            try await screen.settle()
            return screen.texts(withButtons: true)
        }
        var texts = try await said()
        XCTAssertTrue(texts.contains { $0.contains("Install of A") && $0.contains("too old to say") }, "\(texts)")

        await computer.answer("GET jobs/by-key", .refusal(503, "Not now."))
        await reopened.lookForUnansweredOrders()
        await computer.answer("GET jobs/by-key", .data(StandInComputer.job("job-1", "completed", outcome: #""installed""#)))
        await reopened.lookForUnansweredOrders()
        texts = try await said()
        XCTAssertTrue(texts.contains { $0.contains("Install of A") && $0.contains("Your computer got this. Installed.") }, "\(texts)")
        XCTAssertTrue(texts.contains("Open"), "\(texts)")
    }

    func testALostCancelOffersNoSecondInstall() async throws {
        try await startAndWaitForACode()
        await computer.answer("POST jobs/job-1/commands/cancel", .lost)
        let job = try XCTUnwrap(model.presentedInstallJob)
        await model.cancelDailyOperation(jobId: job.id, expectedRevision: 1, expectedUpdatedAt: job.updatedAt)
        XCTAssertNotNil(model.errorMessage)
        XCTAssertNil(model.installRetry)
        await model.retryLastInstall()
        let sent = await computer.count("POST install")
        XCTAssertEqual(sent, 1)
    }

    // MARK: - Who has the page

    func testAnEarlierInstallDoesNotTakeThePageOfTheNext() async throws {
        await computer.answer("POST install", .data(StandInComputer.job("job-1", "queued")), .data(StandInComputer.job("job-2", "queued")))
        let looks = await computer.count("GET status")
        await computer.hold("GET status")
        let first = Task { try await install("A") }
        try await eventually("A is taken and the phone looks") { await computer.count("GET status") == looks + 1 }
        model.requestInstallConsoleClose()

        await computer.hold("POST ipas/import-url")
        let second = Task { try await install("B") }
        try await eventually("B downloads") { await computer.count("POST ipas/import-url") == 2 }
        await computer.release("GET status")
        try await first.value
        XCTAssertEqual(model.installConsoleTitle, "B")
        XCTAssertNil(model.presentedInstallJob, "The task of A does not show under the name of B")
        XCTAssertTrue(model.isSendingInstall)
        XCTAssertTrue(model.isLoading)
        var thirdEnded = false
        let third = Task {
            try await install("C")
            thirdEnded = true
        }
        try await eventually("C ends at once, because B is still on its way") { thirdEnded }
        try await third.value
        let downloads = await computer.count("POST ipas/import-url")
        XCTAssertEqual(downloads, 2, "B is still on its way")

        await computer.release("POST ipas/import-url")
        try await second.value
        XCTAssertEqual(model.presentedInstallJob?.id, "job-2")
        XCTAssertFalse(model.isSendingInstall)
        XCTAssertFalse(model.isLoading)
    }

    func testARenewalAndAReactivationDoNotTakeThePageEither() async throws {
        let presses: [(call: String, press: @MainActor () async -> Void, answer: String)] = [
            ("POST refresh", { await self.model.triggerRefresh(installId: "x") }, #"{"disposition":"accepted","job":\#(StandInComputer.job("job-1", "queued", operation: "refresh"))}"#),
            ("POST apps/y/reactivate", { await self.model.reactivateInstalledApp("y") }, StandInComputer.job("job-1", "queued", operation: "reactivation")),
        ]
        for (call, press, answer) in presses {
            await computer.hold(call)
            let before = await computer.count(call)
            let first = Task { await press() }
            try await eventually("it is sent") { await computer.count(call) == before + 1 }
            await computer.hold("POST ipas/import-url")
            let downloads = await computer.count("POST ipas/import-url")
            await computer.answer("POST install", .data(StandInComputer.job("job-2", "queued")))
            let second = Task { try await install("B") }
            try await eventually("B downloads") { await computer.count("POST ipas/import-url") == downloads + 1 }

            await computer.answerHeld(before + 1, of: call, .data(answer))
            await first.value
            XCTAssertEqual(model.installConsoleTitle, "B", call)
            XCTAssertNil(model.presentedInstallJob, call)
            await computer.release("POST ipas/import-url")
            try await second.value
            XCTAssertEqual(model.presentedInstallJob?.id, "job-2", call)
            model.requestInstallConsoleClose()
        }
    }

    func testAnotherTaskStaysOpenWhenAnInstallIsTaken() async throws {
        await computer.hold("POST install")
        let press = Task { try await install("A") }
        try await eventually("A is sent") { await computer.count("POST install") == 1 }
        model.requestInstallConsoleClose()
        await model.openDailyOperation(jobId: "job-2")
        await computer.answerHeld(1, of: "POST install", .data(StandInComputer.job("job-1", "queued")))
        try await press.value
        XCTAssertEqual(model.presentedInstallJob?.id, "job-2")
    }

    // MARK: - In the background

    private func runInBackground() async -> (succeeded: Bool, words: [String], summary: BackgroundRefreshAttemptSummary?) {
        let notices = LifecycleBackgroundNotificationCenter()
        let coordinator = BackgroundRefreshCoordinator(
            api: APIClient(transport: { [computer] in try await computer.handle($0) }),
            notificationCenter: notices,
            loadStoredPairingIdentity: credentials.load,
            revokeStoredPairingIdentity: credentials.revoke
        )
        let succeeded = await coordinator.performRefreshCycle()
        return await (succeeded, notices.words, coordinator.latestAttemptSummary())
    }

    /// The first app has no answer yet, and the open app finds out what became of it. The second one is due all the same.
    func testWhatIsFoundOutMeanwhileStopsNoOtherRenewal() async throws {
        await computer.answer("GET auto-refresh-states", .data("[\(StandInComputer.renewal("x")),\(StandInComputer.renewal("y"))]"))
        await computer.answer("POST refresh", .late, .data(#"{"disposition":"accepted","job":null}"#))
        let cycle = Task { await runInBackground() }
        try await eventually("the first one is sent") { await computer.count("POST refresh") == 1 }
        for order in UnansweredOrders.of(pairingId: credentials.load()?.id) { UnansweredOrders.retire(order.key) }
        let ended = await cycle.value
        let asked = await computer.bodies("POST refresh").map { $0["installId"] }
        XCTAssertEqual(asked.count, 2)
        XCTAssertEqual(ended.summary?.requested, 1)
        XCTAssertEqual(ended.summary?.failed, 0)
    }

    func testALostAnswerInTheBackgroundIsNoRefusal() async throws {
        await computer.answer("GET auto-refresh-states", .data("[\(StandInComputer.renewal("x"))]"))
        await computer.answer("POST refresh", .lost)
        let first = await runInBackground()
        XCTAssertFalse(first.succeeded)
        XCTAssertEqual(first.summary?.failed, 0)
        XCTAssertEqual(first.summary?.unconfirmed, 1)
        XCTAssertEqual(first.summary?.words, "Asked your computer to renew 0 of 1 apps. It did not answer for 1.")
        XCTAssertEqual(first.words, ["It did not answer for 1 renewal, so it may be running. Open SideLink to see how things are."])

        // The next time asks with the same key.
        _ = await runInBackground()
        let sent = await keys("POST refresh")
        XCTAssertEqual(sent.count, 2)
        XCTAssertEqual(Set(sent).count, 1)

        // And the app finds its task by it.
        await computer.answer("GET jobs/by-key", .data(StandInComputer.job("job-1", "completed", operation: "refresh", outcome: #""renewed""#)))
        let reopened = await openApp()
        XCTAssertEqual(reopened.orderNews.map(\.order.appName), ["App x"])
        XCTAssertEqual(reopened.orderNews.first?.job.outcome, "renewed")
    }

    /// The answer was lost, and the next time the same key brings back what has ended long ago.
    func testATaskThatHasEndedIsNotCalledWaiting() async throws {
        await computer.answer("GET auto-refresh-states", .data("[\(StandInComputer.renewal("x"))]"))
        let ends: [(String, String, notice: [String], summary: String)] = [
            ("failed", "null", ["1 renewal failed on your computer. Open SideLink to see how things are."], "Asked your computer to renew 0 of 1 apps. 1 renewal failed there."),
            ("completed", #""renewed""#, [], "Asked your computer to renew 1 of 1 apps."),
        ]
        for (status, outcome, notice, summary) in ends {
            await computer.answer("POST refresh", .lost, .data(#"{"disposition":"accepted","job":\#(StandInComputer.job("job-1", status, operation: "refresh", outcome: outcome))}"#))
            _ = await runInBackground()
            let run = await runInBackground()
            XCTAssertEqual(run.words, notice, status)
            XCTAssertEqual(run.summary?.words, summary, status)
            XCTAssertEqual(UnansweredOrders.of(pairingId: credentials.load()?.id), [], status)
        }
    }

    func testARefusalAfterSilenceInTheBackgroundIsStillInDoubt() async throws {
        await computer.answer("GET auto-refresh-states", .data("[\(StandInComputer.renewal("x"))]"))
        await computer.answer("POST refresh", .late, .refusal(429, "Wait a moment."))
        let run = await runInBackground()
        XCTAssertEqual(run.summary?.failed, 0)
        XCTAssertEqual(run.summary?.unconfirmed, 1)
        XCTAssertEqual(UnansweredOrders.of(pairingId: credentials.load()?.id).count, 1)
    }

    func testARefusalInTheBackgroundIsSaidAsOne() async throws {
        await computer.answer("GET auto-refresh-states", .data("[\(StandInComputer.renewal("x"))]"))
        await computer.answer("POST refresh", .refusal(409, "No"))
        let run = await runInBackground()
        XCTAssertEqual(run.summary?.failed, 1)
        XCTAssertEqual(run.summary?.unconfirmed, 0)
        XCTAssertEqual(run.words, ["Your computer did not take 1 renewal. Open SideLink to see how things are."])
        XCTAssertEqual(UnansweredOrders.of(pairingId: credentials.load()?.id), [])
    }

    func testAListThatDidNotComeIsNotOneOfZeroApps() async throws {
        await computer.answer("GET auto-refresh-states", .refusal(400, "Not now."))
        let run = await runInBackground()
        XCTAssertEqual(run.summary?.words, "Your computer did not say which apps are due.")
        XCTAssertEqual(run.words.count, 1)
    }

    func testBeingStoppedByIOSIsNoFailure() async throws {
        await computer.answer("GET auto-refresh-states", .data("[\(StandInComputer.renewal("x")),\(StandInComputer.renewal("z"))]"))
        await computer.hold("POST refresh")
        let run = Task { await runInBackground() }
        try await eventually("the first is sent") { await computer.count("POST refresh") == 1 }
        run.cancel()
        await computer.answerHeld(1, of: "POST refresh", .lost)
        let (succeeded, words, summary) = await run.value
        XCTAssertFalse(succeeded)
        XCTAssertEqual(words, [])
        XCTAssertEqual(summary?.words, "Asked your computer to renew 0 of 2 apps. It did not answer for 1. iOS stopped it early.")
        let sent = await computer.count("POST refresh")
        XCTAssertEqual(sent, 1)
    }
}
