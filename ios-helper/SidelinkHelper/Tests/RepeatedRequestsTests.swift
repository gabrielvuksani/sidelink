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

    /// Twice the same press would be a second password or a second code at Apple.
    func testNothingAboutASignInGoesOutTwice() async throws {
        let api = APIClient(transport: { [computer] in try await computer.handle($0) })
        let (url, token) = ("http://127.0.0.1:4010", "test-token")
        let presses: [(call: String, send: () async throws -> Void)] = [
            ("POST apple/signin", { _ = try await api.signInAppleAccount(baseURL: url, token: token, appleId: "a", password: "p") }),
            ("POST apple/2fa", { _ = try await api.submitAppleAccount2FA(baseURL: url, token: token, appleId: "a", password: "p", code: "123456", requestId: "r") }),
            ("POST apple/2fa/sms", { _ = try await api.requestAppleSMS(baseURL: url, token: token, appleId: "a", requestId: "r", phoneId: 1) }),
            ("POST apple/2fa/resend", { _ = try await api.requestNewAppleCode(baseURL: url, token: token, appleId: "a", requestId: "r") }),
            ("POST apple/accounts/one/reauth", { _ = try await api.reauthenticateAppleAccount(baseURL: url, token: token, accountId: "one") }),
            ("POST apple/accounts/one/reauth/2fa", { _ = try await api.submitAppleAccountReauth2FA(baseURL: url, token: token, accountId: "one", code: "123456", requestId: "r") }),
        ]
        for (call, send) in presses {
            await computer.answer(call, .late)
            do {
                try await send()
                XCTFail(call)
            } catch {}
            let sent = await computer.count(call)
            XCTAssertEqual(sent, 1, call)
        }
        // Looking asks Apple for nothing.
        await computer.answer("GET apple/code-requests/r", .late, .data(#"{"request":null,"isSignedIn":false}"#))
        let state = try await api.appleCodeState(baseURL: url, token: token, requestId: "r")
        XCTAssertEqual(state?.isSignedIn, false)
        await computer.answer("POST apple/accounts/one/code-request", .late, .data("null"))
        _ = try await api.openAppleCode(baseURL: url, token: token, accountId: "one")
    }

    func testAReadAndACommandWithAKeyMayGoOutAgain() async throws {
        let api = APIClient(transport: { [computer] in try await computer.handle($0) })
        await computer.answer("GET certificates", .late, .data("[]"))
        _ = try await api.listCertificates(baseURL: "http://127.0.0.1:4010", token: "test-token")
        await computer.answer("POST install", .late, .data(StandInComputer.job("job", "queued")))
        _ = try await api.startInstall(baseURL: "http://127.0.0.1:4010", token: "test-token", ipaId: "f", accountId: "one", deviceUdid: "a", idempotencyKey: "key")
        let keys = await computer.keys("POST install")
        XCTAssertEqual(keys, ["key", "key"])
    }
}
