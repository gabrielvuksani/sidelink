import XCTest
@testable import SidelinkHelper

/// At the address of the computer there can be the login page of a Wi-Fi, a router or another program. What they say
/// proves nothing about SideLink: not that a pairing is over, not that it is too old, and not that something was done.
@MainActor
final class WhoAnswersTests: XCTestCase {
    private let computer = StandInComputer()
    private let address = "http://127.0.0.1:4010"
    private let html = "<html><body>Welcome to the hotel. Sign in to use the Wi-Fi.</body></html>"

    private func api(_ status: Int, _ body: String) -> APIClient {
        APIClient(transport: { request in
            (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
        })
    }

    private typealias Request = (what: String, send: (APIClient) async throws -> Void)

    /// Everything the phone asks its computer for.
    private func everyRequest(_ file: URL) -> [Request] {
        let (url, token) = (address, "test-token")
        return [
            ("status", { _ = try await $0.fetchStatus(baseURL: url, token: token, deviceId: nil) }),
            ("config", { _ = try await $0.fetchConfig(baseURL: url, token: token) }),
            ("today", { _ = try await $0.fetchDailyOperations(baseURL: url, token: token) }),
            ("renewals", { _ = try await $0.listAutoRefreshStates(baseURL: url, token: token) }),
            ("accounts", { _ = try await $0.listAccounts(baseURL: url, token: token) }),
            ("devices", { _ = try await $0.listDevices(baseURL: url, token: token) }),
            ("files", { _ = try await $0.listIpas(baseURL: url, token: token) }),
            ("tasks", { _ = try await $0.listInstallJobs(baseURL: url, token: token) }),
            ("a task", { _ = try await $0.getInstallJob(baseURL: url, token: token, jobId: "j") }),
            ("its log", { _ = try await $0.getInstallJobLogs(baseURL: url, token: token, jobId: "j") }),
            ("by key", { _ = try await $0.findInstallJob(baseURL: url, token: token, key: "k") }),
            ("apps", { _ = try await $0.listInstalledApps(baseURL: url, token: token, deviceUdid: nil) }),
            ("other apps", { _ = try await $0.listAllDeviceApps(baseURL: url, token: token, deviceUdid: "d") }),
            ("log", { _ = try await $0.listLogs(baseURL: url, token: token) }),
            ("App IDs", { _ = try await $0.listAppIds(baseURL: url, token: token) }),
            ("App IDs at Apple", { _ = try await $0.listAppIds(baseURL: url, token: token, sync: true) }),
            ("their number", { _ = try await $0.getAppIdUsage(baseURL: url, token: token) }),
            ("certificates", { _ = try await $0.listCertificates(baseURL: url, token: token) }),
            ("trusted sources", { _ = try await $0.listTrustedSources(baseURL: url, token: token) }),
            ("sources", { _ = try await $0.listSources(baseURL: url, token: token) }),
            ("what goes with an account", { _ = try await $0.describeRemoval(baseURL: url, token: token, accountId: "a") }),
            ("install", { _ = try await $0.startInstall(baseURL: url, token: token, ipaId: "f", accountId: "a", deviceUdid: "d", idempotencyKey: "k") }),
            ("renew", { _ = try await $0.triggerRefresh(baseURL: url, token: token, installId: "x", idempotencyKey: "k") }),
            ("reactivate", { _ = try await $0.reactivateInstalledApp(baseURL: url, token: token, appId: "x", idempotencyKey: "k") }),
            ("renew all", { _ = try await $0.refreshAll(baseURL: url, token: token) }),
            ("deactivate", { _ = try await $0.deactivateInstalledApp(baseURL: url, token: token, appId: "x") }),
            ("stop tracking", { try await $0.deleteInstalledApp(baseURL: url, token: token, appId: "x") }),
            ("cancel", { try await $0.cancelInstallJob(baseURL: url, token: token, jobId: "j", expectedRevision: 1, expectedUpdatedAt: "") }),
            ("the switch", { _ = try await $0.setAutomaticRenewal(baseURL: url, token: token, isOn: true) }),
            ("add a source", { try await $0.addSource(baseURL: url, token: token, urlString: "https://example.com") }),
            ("read a source", { try await $0.refreshSource(baseURL: url, token: token, sourceId: "s") }),
            ("remove a source", { try await $0.deleteSource(baseURL: url, token: token, sourceId: "s") }),
            ("import", { _ = try await $0.importIpaFromURL(baseURL: url, token: token, urlString: "https://example.com/a.ipa") }),
            ("upload", { _ = try await $0.uploadIpa(baseURL: url, token: token, file: file) }),
            ("delete an App ID", { try await $0.deleteAppId(baseURL: url, token: token, appId: "i") }),
            ("sign in", { _ = try await $0.signInAppleAccount(baseURL: url, token: token, appleId: "one@example.com", password: "p") }),
            ("sign in again", { _ = try await $0.reauthenticateAppleAccount(baseURL: url, token: token, accountId: "a") }),
            ("remove an account", { try await $0.deleteAppleAccount(baseURL: url, token: token, accountId: "a") }),
            ("pair", { _ = try await $0.pair(baseURL: url, code: "123456") }),
        ]
    }

    func testNothingElseIsTakenForSideLink() async throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("who-answers.ipa")
        try Data([1]).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let strangers = [(200, html), (401, html), (403, html), (404, html), (200, "{}"), (200, "[]"), (200, ""), (401, #"{"error":"login required"}"#), (200, #"{"ok":"yes"}"#),
                         // It can say `ok` too, but not what SideLink always says with it.
                         (200, #"{"ok":false}"#), (401, #"{"ok":true}"#), (404, #"{"ok":true}"#)]
        for (status, body) in strangers {
            for request in everyRequest(file) {
                do {
                    try await request.send(api(status, body))
                    XCTFail("\(request.what) took \(status) \(body) for an answer")
                } catch HelperAPIError.notSideLink(let said) {
                    XCTAssertEqual(said, status)
                } catch { XCTFail("\(request.what), \(status) \(body): \(error)") }
            }
        }
    }

    /// The website's login guard said no, and then something else answers, or the network changed in between.
    func testAPageAtConfigEndsNoPairingAndMakesNothingOld() async throws {
        for refusal in [401, 403] { for (status, page) in [(200, html), (401, html), (200, "{}"), (200, #"{"ok":true}"#), (200, #"{"ok":true,"data":{"name":"Router"}}"#), (401, #"{"ok":true}"#)] {
            let api = APIClient(transport: { request in
                let isConfig = request.url!.path.hasSuffix("/config")
                let body = isConfig ? page : #"{"ok":false,"error":"Authentication required"}"#
                return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: isConfig ? status : refusal, httpVersion: nil, headerFields: nil)!)
            })
            do {
                _ = try await api.fetchDailyOperations(baseURL: address, token: "test-token")
                XCTFail("It took a page for an answer")
            } catch HelperAPIError.notSideLink {
            } catch { XCTFail("\(refusal), then \(status) \(page): \(error)") }
        } }
    }

    /// The pairing ended between two questions. Whatever the first answer was, it is over.
    func testWhenConfigSaysThatItIsOverItIsOver() async throws {
        for refusal in [401, 403] {
            await computer.answer("GET today", .refusal(refusal, "Setup required: create admin account first"))
            await computer.answer("GET config", .refusal(401, "Invalid or missing helper token"))
            let model = pairedModel(computer)
            await model.refreshDailyOperations()
            XCTAssertFalse(model.isPaired, "\(refusal)")
            XCTAssertEqual(model.errorMessage, "Your computer does not know this device any more. Pair again.")
        }
        // The same when somebody presses the switch.
        do {
            let over = StandInComputer()
            await over.answer("POST automatic-renewal", .refusal(403, "Setup required: create admin account first"))
            await over.answer("GET config", .refusal(401, "Invalid or missing helper token"))
            _ = try await APIClient(transport: { try await over.handle($0) }).setAutomaticRenewal(baseURL: address, token: "test-token", isOn: true)
            XCTFail("It is over")
        } catch HelperAPIError.unauthorized {
        } catch { XCTFail("\(error)") }
    }

    /// Apple refused with a 401, at an address that has nothing to do with Apple otherwise.
    func testARefusalWithACodeIsNotAboutThePairing() async throws {
        do {
            try await api(401, #"{"ok":false,"code":"APPLE_AUTH_FAILED","error":"Signing in to Apple did not work."}"#).deleteAppId(baseURL: address, token: "test-token", appId: "i")
            XCTFail("It was refused")
        } catch HelperAPIError.commandRejected(_, let code, let message) {
            XCTAssertEqual(code, "APPLE_AUTH_FAILED")
            XCTAssertEqual(message, "Signing in to Apple did not work.")
        }
    }

    /// A source is anywhere, and its list has a form of its own.
    func testASourceNeedsNoFormOfSideLink() async throws {
        let list = try await api(200, #"{"name":"Made-Up Source","apps":[]}"#).fetchSourceManifest(urlString: "https://example.com/source.json")
        XCTAssertEqual(list.name, "Made-Up Source")
    }

    // MARK: - In the app

    func testInAHotelEverythingStaysAndNothingIsClaimed() async throws {
        for status in [200, 401, 403] {
            await computer.answerAs(nil)
            await computer.answer("GET accounts", .data("[\(StandInComputer.account("one"))]"))
            let model = pairedModel(computer)
            await model.refreshAll()
            XCTAssertEqual(model.computer, .answers)
            let synced = model.dailyOperationsLastSyncedAt

            await computer.answerAs((status, html))
            await model.refreshAll()
            await model.refreshOperationActivity()
            XCTAssertTrue(model.isPaired, "\(status)")
            XCTAssertEqual(model.computer, .notReached, "\(status)")
            XCTAssertEqual(model.loadProblem, "Something other than SideLink answered, such as the login page of a Wi-Fi. Check the network.")
            XCTAssertTrue(model.dailyOperationsError?.hasPrefix("Something other than SideLink answered") == true, model.dailyOperationsError ?? "none")
            XCTAssertEqual(model.dailyOperationsLastSyncedAt, synced)
            XCTAssertTrue(model.activityError?.hasPrefix("Something other than SideLink answered") == true, model.activityError ?? "none")
            XCTAssertEqual(model.accounts.map(\.id), ["one"])
            XCTAssertNotNil(model.automaticRenewalDoubt)
            XCTAssertFalse([model.todayNotice, model.activityNotice].contains { $0.detail.contains("has to be updated") || $0.detail.hasPrefix("Your computer answer") })

            // Home again.
            await computer.answerAs(nil)
            await model.refreshAll()
            XCTAssertEqual(model.computer, .answers)
            XCTAssertNil(model.loadProblem)
            XCTAssertNil(model.automaticRenewalDoubt)
        }
    }

    /// The page came after the last look, so the press still goes out.
    func testAPageHasDoneNothingAndKeepsTheKey() async throws {
        await computer.answer("GET accounts", .data("[\(StandInComputer.account("one"))]"))
        let model = pairedModel(computer)
        await model.refreshAll()
        let identity = try XCTUnwrap(model.currentPairingIdentity())
        await computer.answerAs((200, html))
        await model.deleteAppleAccount("one")
        XCTAssertEqual(model.accounts.map(\.id), ["one"], "Nobody said that it is gone")
        XCTAssertNotNil(model.errorMessage)
        XCTAssertNil(model.toastMessage)

        let order = UnansweredOrder(key: "k", pairingId: identity.id, work: .renewal(appId: "x"), appName: "App", deviceName: "")
        _ = try? await UnansweredOrders.send(order) { key in
            try await api(401, html).triggerRefresh(baseURL: address, token: "test-token", installId: "x", idempotencyKey: key)
        }
        XCTAssertEqual(UnansweredOrders.of(pairingId: identity.id).map(\.key), ["k"])
        XCTAssertTrue(model.isPaired)
    }

    func testTheBackgroundEndsNoPairingInAHotel() async throws {
        let credentials = LifecyclePairingCredentialStore()
        let identity = try XCTUnwrap(credentials.store(baseURL: address, token: "test-token"))
        for status in [200, 401] {
            let coordinator = BackgroundRefreshCoordinator(
                api: api(status, html),
                notificationCenter: LifecycleBackgroundNotificationCenter(),
                loadStoredPairingIdentity: credentials.load,
                revokeStoredPairingIdentity: credentials.revoke
            )
            let succeeded = await coordinator.performRefreshCycle()
            XCTAssertFalse(succeeded)
            XCTAssertEqual(credentials.load(), identity, "\(status)")
            XCTAssertEqual(coordinator.latestAttemptSummary()?.words, "Your computer did not say which apps are due.")
        }
    }

    // MARK: - The live connection

    func testTheLiveConnectionTakesOnlyAStreamOfSideLink() throws {
        func answer(_ status: Int, _ type: String?) throws -> HTTPURLResponse {
            try XCTUnwrap(HTTPURLResponse(url: URL(string: address)!, statusCode: status, httpVersion: nil, headerFields: type.map { ["Content-Type": $0] }))
        }
        XCTAssertNil(SSEClient.problem(with: try answer(200, "text/event-stream")))
        XCTAssertNil(SSEClient.problem(with: try answer(200, "text/event-stream; charset=utf-8")))
        for (status, type) in [(200, "text/html"), (200, nil), (302, "text/html"), (502, "text/event-stream")] as [(Int, String?)] {
            XCTAssertNotNil(SSEClient.problem(with: try answer(status, type)), "\(status) \(type ?? "no type")")
        }
        guard case SSEStreamingError.refused? = SSEClient.problem(with: try answer(401, "text/html")) else { return XCTFail("A 401 there is not the end of a pairing") }
    }

    func testARefusedLiveConnectionAsksBeforeThePairingEnds() async throws {
        let over = StandInComputer.Answer.refusal(401, "Pair again with your computer.")
        for (what, isOver) in [("config answers", false), ("a page", false), ("it is over", true)] {
            await computer.answerAs(nil)
            let stream = LifecycleSSEStream()
            let model = pairedModel(computer, stream: stream)
            model.connectSSEIfPossible()
            if what == "a page" { await computer.answerAs((401, html)) }
            if isOver { await computer.answer("GET config", over) }
            let before = await computer.count("GET config")
            stream.emitFailure(connectionID: try XCTUnwrap(stream.connectionIDs().last), error: SSEStreamingError.refused)
            try await eventually("it has asked") { await computer.count("GET config") > before }
            if isOver { try await eventually("it is over") { !model.isPaired } } else { try await Task.sleep(nanoseconds: 50_000_000) }
            XCTAssertEqual(model.isPaired, !isOver, what)
            model.invalidate()
        }
    }
}
