import XCTest
@testable import SidelinkHelper

/// Only what is safe twice goes out twice. Nothing that reaches Apple does without a press.
@MainActor
final class RepeatedRequestsTests: XCTestCase {
    private let computer = StandInComputer()
    private var model: HelperViewModel!
    private let saved = #"[{"id":"i","accountId":"one","teamId":"T","bundleId":"com.example.app","name":"App","originalBundleId":"com.example.app","createdAt":"","inUse":false}]"#
    private let check = "GET app-ids?sync=true&signIn=true"

    override func setUp() async throws {
        await computer.answer("GET app-ids", .data(saved))
        model = pairedModel(computer)
        await model.loadAppIds()
    }

    override func tearDown() async throws { model.clearPairing() }

    func testARefusedDeletionIsAskedOfAppleOnce() async throws {
        await computer.answer("DELETE app-ids/i", .refusal(502, "Apple did not delete it."))
        await model.deleteAppId("i")
        let sent = await computer.count("DELETE app-ids/i")
        XCTAssertEqual(sent, 1)
        XCTAssertEqual(model.errorMessage, "Apple did not delete it.")
        XCTAssertEqual(model.appIds.map(\.id), ["i"])
    }

    func testADeletionWithoutAnAnswerIsLookedUpAndNotRepeated() async throws {
        await computer.answer("DELETE app-ids/i", .late)
        await model.deleteAppId("i")
        XCTAssertNotNil(model.errorMessage, "The row is still there, so nobody knows")

        await computer.answer("GET app-ids", .data("[]"))
        await model.deleteAppId("i")
        XCTAssertEqual(model.appIds.count, 0)
        XCTAssertNil(model.errorMessage)
        XCTAssertEqual(model.toastMessage, "App ID deleted")
        let sent = await computer.count("DELETE app-ids/i")
        XCTAssertEqual(sent, 2, "One for each press")
    }

    func testCheckWithAppleGoesOutOnce() async throws {
        for answer in [StandInComputer.Answer.late, .refusal(502, "Apple did not answer.")] {
            let before = await computer.requests.filter { $0.query == check }.count
            await computer.answer(check, answer)
            await model.checkAppIdsWithApple()
            let after = await computer.requests.filter { $0.query == check }.count
            XCTAssertEqual(after, before + 1)
            XCTAssertNotNil(model.errorMessage)
            XCTAssertEqual(model.appIds.map(\.id), ["i"])
        }
    }

    func testDeletingAnythingGoesOutOnce() async throws {
        let api = APIClient(transport: { [computer] in try await computer.handle($0) })
        let deletions: [(call: String, send: () async throws -> Void)] = [
            ("DELETE apps/x", { try await api.deleteInstalledApp(baseURL: "http://127.0.0.1:4010", token: "test-token", appId: "x") }),
            ("DELETE sources/s", { try await api.deleteSource(baseURL: "http://127.0.0.1:4010", token: "test-token", sourceId: "s") }),
            ("DELETE apple/accounts/one", { try await api.deleteAppleAccount(baseURL: "http://127.0.0.1:4010", token: "test-token", accountId: "one") }),
        ]
        for (call, send) in deletions {
            await computer.answer(call, .late)
            do {
                try await send()
                XCTFail(call)
            } catch {}
            let sent = await computer.count(call)
            XCTAssertEqual(sent, 1, call)
        }
    }

    func testAReadMayGoOutAgain() async throws {
        let api = APIClient(transport: { [computer] in try await computer.handle($0) })
        await computer.answer("GET certificates", .late, .data("[]"))
        _ = try await api.listCertificates(baseURL: "http://127.0.0.1:4010", token: "test-token")
        let sent = await computer.count("GET certificates")
        XCTAssertEqual(sent, 2)
    }

    /// Everything that starts or changes something passes the same place right before it leaves.
    func testOnlyReadsLeaveWithoutThePairing() async throws {
        let api = APIClient(transport: { [computer] in try await computer.handle($0) }).sendingOnly { _, _ in false }
        let (url, token) = ("http://127.0.0.1:4010", "test-token")
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("small.ipa")
        try Data([1]).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let commands: [(String, () async throws -> Void)] = [
            ("install", { _ = try await api.startInstall(baseURL: url, token: token, ipaId: "f", accountId: "one", deviceUdid: "a", idempotencyKey: "k") }),
            ("renew", { _ = try await api.triggerRefresh(baseURL: url, token: token, installId: "x", idempotencyKey: "k") }),
            ("reactivate", { _ = try await api.reactivateInstalledApp(baseURL: url, token: token, appId: "x", idempotencyKey: "k") }),
            ("renew all", { _ = try await api.refreshAll(baseURL: url, token: token) }),
            ("deactivate", { _ = try await api.deactivateInstalledApp(baseURL: url, token: token, appId: "x") }),
            ("stop tracking", { try await api.deleteInstalledApp(baseURL: url, token: token, appId: "x") }),
            ("cancel", { try await api.cancelInstallJob(baseURL: url, token: token, jobId: "j", expectedRevision: 1, expectedUpdatedAt: "") }),
            ("code for a task", { try await api.submitInstallJob2FA(baseURL: url, token: token, jobId: "j", code: "123456", expectedRevision: 1, expectedUpdatedAt: "") }),
            ("switch", { _ = try await api.setAutomaticRenewal(baseURL: url, token: token, isOn: true) }),
            ("add a source", { try await api.addSource(baseURL: url, token: token, urlString: "https://example.com") }),
            ("read a source again", { try await api.refreshSource(baseURL: url, token: token, sourceId: "s") }),
            ("remove a source", { try await api.deleteSource(baseURL: url, token: token, sourceId: "s") }),
            ("import", { _ = try await api.importIpaFromURL(baseURL: url, token: token, urlString: "https://example.com/a.ipa") }),
            ("upload", { _ = try await api.uploadIpa(baseURL: url, token: token, file: file) }),
            ("check with Apple", { _ = try await api.listAppIds(baseURL: url, token: token, sync: true) }),
            ("delete an App ID", { try await api.deleteAppId(baseURL: url, token: token, appId: "i") }),
            ("sign in", { _ = try await api.signInAppleAccount(baseURL: url, token: token, appleId: "one@example.com", password: "p") }),
            ("remove an account", { try await api.deleteAppleAccount(baseURL: url, token: token, accountId: "one") }),
        ]
        await computer.answer("GET certificates", .data("[]"))
        let before = await computer.requests.count
        for (what, send) in commands {
            do {
                try await send()
                XCTFail("\(what) left")
            } catch HelperAPIError.notSent {
            } catch { XCTFail("\(what): \(error)") }
        }
        var sent = await computer.requests.count
        XCTAssertEqual(sent, before)
        _ = try await api.listCertificates(baseURL: url, token: token)
        sent = await computer.requests.count
        XCTAssertEqual(sent, before + 1)
    }

    /// Whoever pressed leaves while the phone still checks the pairing. It has a deadline beside it, and that one may not
    /// say that nobody knows what became of it.
    func testWhatWasLeftBeforeItLeftIsNotInDoubt() async throws {
        actor Gate {
            private(set) var isReached = false
            private var waiting: CheckedContinuation<Void, Never>?
            func pass() async { await withCheckedContinuation { waiting = $0; isReached = true } }
            func open() { waiting?.resume(); waiting = nil }
        }
        let gate = Gate()
        let api = APIClient(transport: { [computer] in try await computer.handle($0) }).sendingOnly { _, _ in await gate.pass(); return true }
        let press = Task { try await api.setAutomaticRenewal(baseURL: "http://127.0.0.1:4010", token: "test-token", isOn: true) }
        try await eventually("it is about to leave") { await gate.isReached }
        press.cancel()
        try await Task.sleep(nanoseconds: 50_000_000)
        await gate.open()
        do {
            _ = try await press.value
            XCTFail("It was left")
        } catch HelperAPIError.notSent {
        } catch { XCTFail("\(error)") }
        let sent = await computer.count("POST automatic-renewal")
        XCTAssertEqual(sent, 0)
    }

    /// What somebody has pressed goes now or not at all. Minutes later it may not be right any more.
    func testOnlyAReadWaitsForTheNetwork() async throws {
        XCTAssertTrue(APIClient.configuration(waits: true).waitsForConnectivity)
        XCTAssertFalse(APIClient.configuration(waits: false).waitsForConnectivity)

        // And each goes the way that is meant for it.
        actor Ways {
            private(set) var taken: [String] = []
            func take(_ way: String, _ request: URLRequest) -> (Data, URLResponse) {
                taken.append(way)
                return (Data(#"{"ok":true,"data":[]}"#.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }
        }
        let ways = Ways()
        let api = APIClient(transport: { await ways.take("waits", $0) }, commandTransport: { await ways.take("goes now", $0) })
        _ = try await api.listCertificates(baseURL: "http://127.0.0.1:4010", token: "test-token")
        try await api.deleteInstalledApp(baseURL: "http://127.0.0.1:4010", token: "test-token", appId: "x")
        let taken = await ways.taken
        XCTAssertEqual(taken, ["waits", "goes now"])
    }
}
