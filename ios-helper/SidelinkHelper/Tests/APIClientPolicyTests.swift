import Foundation
import XCTest
@testable import SidelinkHelper

final class APIClientPolicyTests: XCTestCase {
    func testForegroundGETRetriesOneTransientFailure() async throws {
        let transport = PolicySequenceTransport(outcomes: [
            .networkError(.networkConnectionLost),
            .response(status: 200),
        ])
        let client = APIClient(transport: { try await transport.handle($0) })

        let (_, response) = try await client.perform(
            request(method: "GET"),
            policy: .foregroundLiveness,
            mayRepeat: true
        )

        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let attemptCount = await transport.attemptCount()
        XCTAssertEqual(attemptCount, 2)
    }

    func testForegroundGETStopsAfterTwoServiceUnavailableResponses() async throws {
        let transport = PolicySequenceTransport(outcomes: [
            .response(status: 503),
            .response(status: 503),
            .response(status: 200),
        ])
        let client = APIClient(transport: { try await transport.handle($0) })
        let startedAt = Date()

        let (_, response) = try await client.perform(
            request(method: "GET"),
            policy: .foregroundLiveness,
            mayRepeat: true
        )

        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 503)
        XCTAssertLessThan(Date().timeIntervalSince(startedAt), 1)
        let attemptCount = await transport.attemptCount()
        XCTAssertEqual(attemptCount, 2)
    }

    func testPairPOSTIsNeverReplayed() async throws {
        let transport = PolicySequenceTransport(outcomes: [
            .response(status: 503),
            .response(status: 200),
        ])
        let client = APIClient(transport: { try await transport.handle($0) })

        do {
            _ = try await client.pair(baseURL: "https://host.test", code: "123456")
            XCTFail("Expected pairing to fail")
        } catch {
            XCTAssertEqual(error.localizedDescription, "Unavailable")
        }

        let attemptCount = await transport.attemptCount()
        XCTAssertEqual(attemptCount, 1)
    }

    func testPairDeadlineCancelsUnderlyingTransportAndRequiresFreshCode() async throws {
        let transport = PolicyCancellationTransport()
        let client = APIClient(
            transport: { try await transport.handle($0) },
            foregroundDeadline: 0.05
        )
        let startedAt = Date()

        do {
            _ = try await client.pair(baseURL: "https://host.test", code: "123456")
            XCTFail("Expected pairing deadline")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("Make a new code there"))
        }

        XCTAssertLessThan(Date().timeIntervalSince(startedAt), 0.5)
        let state = await transport.state()
        XCTAssertEqual(state.attempts, 1)
        XCTAssertEqual(state.cancellations, 1)
    }

    func testResilientPolicyStillAllowsThreeAttempts() async throws {
        let transport = PolicySequenceTransport(outcomes: [
            .response(status: 503),
            .response(status: 503),
            .response(status: 503),
            .response(status: 200),
        ])
        let client = APIClient(transport: { try await transport.handle($0) })

        let (_, response) = try await client.perform(request(method: "GET"), mayRepeat: true)

        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 503)
        let attemptCount = await transport.attemptCount()
        XCTAssertEqual(attemptCount, 3)
    }

    func testJobCommandsSendTheExactRenderedReceiptVersion() async throws {
        let transport = CommandCaptureTransport(
            status: 200,
            json: #"{"ok":true}"#
        )
        let client = APIClient(transport: { await transport.handle($0) })

        try await client.cancelInstallJob(
            baseURL: "https://host.test",
            token: "token",
            jobId: "job-a",
            expectedRevision: 7,
            expectedUpdatedAt: "2026-07-21T12:00:00.000Z"
        )
        try await client.submitInstallJob2FA(
            baseURL: "https://host.test",
            token: "token",
            jobId: "job-b",
            code: "123456",
            requestId: nil,
            expectedRevision: 8,
            expectedUpdatedAt: "2026-07-21T12:01:00.000Z"
        )

        let requests = await transport.requests()
        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(requests[0].path, "/api/helper/jobs/job-a/commands/cancel")
        XCTAssertEqual(requests[0].jsonBody?["expectedRevision"] as? Int, 7)
        XCTAssertEqual(
            requests[0].jsonBody?["expectedUpdatedAt"] as? String,
            "2026-07-21T12:00:00.000Z"
        )
        XCTAssertEqual(requests[1].path, "/api/helper/jobs/job-b/commands/2fa")
        XCTAssertEqual(requests[1].jsonBody?["code"] as? String, "123456")
        XCTAssertEqual(requests[1].jsonBody?["expectedRevision"] as? Int, 8)
    }

    func testJobVersionMismatchRemainsMachineReadable() async throws {
        let transport = CommandCaptureTransport(
            status: 409,
            json: #"{"ok":false,"code":"JOB_VERSION_MISMATCH","error":"Receipt changed"}"#
        )
        let client = APIClient(transport: { await transport.handle($0) })

        do {
            try await client.cancelInstallJob(
                baseURL: "https://host.test",
                token: "token",
                jobId: "job-a",
                expectedRevision: 7,
                expectedUpdatedAt: "2026-07-21T12:00:00.000Z"
            )
            XCTFail("Expected stale receipt rejection")
        } catch HelperAPIError.commandRejected(let status, let code, let message) {
            XCTAssertEqual(status, 409)
            XCTAssertEqual(code, "JOB_VERSION_MISMATCH")
            XCTAssertEqual(message, "Receipt changed")
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    func testARefusalShowsTheComputersWords() async throws {
        let cases: [(status: Int, json: String, expected: String)] = [
            (400, #"{"ok":false,"code":"APP_FILE_BROKEN","error":"This app file is broken."}"#, "This app file is broken."),
            (401, #"{"ok":false,"code":"APPLE_2FA_INVALID_CODE","error":"That code was wrong."}"#, "That code was wrong."),
            (401, #"{"ok":false,"error":"Invalid or missing helper token"}"#, "Your computer does not know this device any more. Pair again."),
            (502, "<html>Bad gateway</html>", "The code was not accepted."),
        ]
        for testCase in cases {
            let transport = CommandCaptureTransport(status: testCase.status, json: testCase.json)
            let client = APIClient(transport: { await transport.handle($0) })
            do {
                _ = try await client.submitAppleAccountReauth2FA(
                    baseURL: "https://host.test",
                    token: "token",
                    accountId: "account-a",
                    code: "123456",
                    requestId: nil
                )
                XCTFail("Expected a refusal")
            } catch {
                XCTAssertEqual(error.localizedDescription, testCase.expected)
            }
        }
    }

    func testABrokenFileIsNamedAfterAnUpload() async throws {
        let transport = CommandCaptureTransport(
            status: 400,
            json: #"{"ok":false,"code":"APP_FILE_NO_APP","error":"There is no app in this file."}"#
        )
        let client = APIClient(transport: { await transport.handle($0) })
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("broken.ipa")
        try Data([1]).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        do {
            _ = try await client.uploadIpa(baseURL: "https://host.test", token: "token", file: file)
            XCTFail("Expected a refusal")
        } catch {
            XCTAssertEqual(error.localizedDescription, "There is no app in this file.")
        }
    }

    func testAskingForANewCodeNamesTheAppleID() async throws {
        let transport = CommandCaptureTransport(status: 200, json: #"{"ok":true}"#)
        let client = APIClient(transport: { await transport.handle($0) })

        let known = try await client.requestNewAppleCode(baseURL: "https://host.test", token: "token", appleId: "person@example.com", requestId: nil)
        XCTAssertNil(known, "An older computer says nothing about the new code")
        _ = try await client.requestAppleSMS(baseURL: "https://host.test", token: "token", appleId: "person@example.com", requestId: "the one on the screen", phoneId: 2)

        let requests = await transport.requests()
        XCTAssertEqual(requests.map(\.path), ["/api/helper/apple/2fa/resend", "/api/helper/apple/2fa/sms"])
        XCTAssertEqual(requests[0].jsonBody?["appleId"] as? String, "person@example.com")
        XCTAssertNil(requests[0].jsonBody?["requestId"])
        XCTAssertEqual(requests[1].jsonBody?["phoneId"] as? String, "2")
        XCTAssertEqual(requests[1].jsonBody?["requestId"] as? String, "the one on the screen")
    }

    func testOnlyARealAddressIsAtHome() {
        for host in ["localhost", "studio-mac.local", "127.0.0.1", "10.1.2.3", "172.16.0.9", "192.168.1.4", "::1", "[::1]", "fe80::1", "fd12:3456::1"] {
            XCTAssertTrue(SidelinkNetworkUtil.isLocalHost(host), host)
        }
        for host in ["10.1.example.com", "127.0.example.com", "fcexample.com", "fd-example.com", "fe80.example.com", "172.32.0.1", "8.8.8.8", "10.1", "example.com"] {
            XCTAssertFalse(SidelinkNetworkUtil.isLocalHost(host), host)
        }
    }

    func testAppIDUsageHasALimitOnlyWhenTheComputerSendsOne() throws {
        let json = #"[{"accountId":"a","appleId":"free@example.com","teamId":"T","weeklyCreated":3,"maxWeekly":10,"weeklyLimit":10},"#
            + #"{"accountId":"b","appleId":"paid@example.com","teamId":"T","weeklyCreated":3,"maxWeekly":10,"weeklyLimit":null},"#
            + #"{"accountId":"c","appleId":"old@example.com","teamId":"T","weeklyCreated":3,"maxWeekly":10}]"#
        let usage = try JSONDecoder().decode([HelperAppIdUsageDTO].self, from: Data(json.utf8))
        XCTAssertEqual(usage.map(\.weeklyLimit), [10, nil, nil])
    }

    func testEachInstallationHasItsOwnDates() throws {
        func json(_ id: String, _ expiresAt: String) -> String {
            #"{"installedAppId":""# + id + #"","bundleId":"com.example.app","appName":"App","deviceUdid":"d-"# + id
                + #"","expiresAt":""# + expiresAt + #"","isExpired":false,"needsRefresh":false,"msUntilExpiry":1,"refreshInProgress":false}"#
        }
        let states = try JSONDecoder().decode(
            [AutoRefreshStateDTO].self,
            from: Data("[\(json("mine", "2027-01-02T00:00:00.000Z")),\(json("other", "2027-01-05T00:00:00.000Z"))]".utf8)
        )
        func install(_ id: String) -> InstalledAppDTO {
            InstalledAppDTO(
                id: id, status: "active", bundleId: "com.example.app", originalBundleId: "com.example.app",
                appName: "App", appVersion: "1", deviceUdid: "d", accountId: "a", installedAt: "",
                expiresAt: "", refreshCount: 0, lastRefreshAt: nil
            )
        }
        XCTAssertEqual(states.state(of: install("other"))?.expiresAt, "2027-01-05T00:00:00.000Z")
        XCTAssertNil(states.state(of: install("new")), "Another phone's dates are never shown")
    }

    func testJobCommandsRequireADecodedPositiveAcknowledgement() async throws {
        let transport = CommandCaptureTransport(status: 200, json: #"{}"#)
        let client = APIClient(transport: { await transport.handle($0) })

        do {
            try await client.cancelInstallJob(
                baseURL: "https://host.test",
                token: "token",
                jobId: "job-a",
                expectedRevision: 7,
                expectedUpdatedAt: "2026-07-21T12:00:00.000Z"
            )
            XCTFail("Expected cancellation acknowledgement failure")
        } catch HelperAPIError.server(let message) {
            XCTAssertTrue(message.contains("did not say whether"))
        } catch {
            XCTFail("Unexpected cancellation error: \(error)")
        }

        do {
            try await client.submitInstallJob2FA(
                baseURL: "https://host.test",
                token: "token",
                jobId: "job-b",
                code: "123456",
                requestId: nil,
                expectedRevision: 8,
                expectedUpdatedAt: "2026-07-21T12:01:00.000Z"
            )
            XCTFail("Expected verification acknowledgement failure")
        } catch HelperAPIError.server(let message) {
            XCTAssertTrue(message.contains("did not say whether"))
        } catch {
            XCTFail("Unexpected verification error: \(error)")
        }
    }

    private func request(method: String) -> URLRequest {
        var request = URLRequest(url: URL(string: "https://host.test/api/helper/jobs")!)
        request.httpMethod = method
        return request
    }
}

private struct CommandRecordedRequest: Sendable {
    let path: String
    let body: Data?

    var jsonBody: [String: Any]? {
        guard let body else { return nil }
        return try? JSONSerialization.jsonObject(with: body) as? [String: Any]
    }
}

private actor CommandCaptureTransport {
    private let status: Int
    private let json: String
    private var captured: [CommandRecordedRequest] = []

    init(status: Int, json: String) {
        self.status = status
        self.json = json
    }

    func handle(_ request: URLRequest) -> (Data, URLResponse) {
        captured.append(CommandRecordedRequest(
            path: request.url?.path ?? "",
            body: request.httpBody
        ))
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        return (Data(json.utf8), response)
    }

    func requests() -> [CommandRecordedRequest] {
        captured
    }
}

private actor PolicySequenceTransport {
    enum Outcome: Sendable {
        case networkError(URLError.Code)
        case response(status: Int)
    }

    private var outcomes: [Outcome]
    private var attempts = 0

    init(outcomes: [Outcome]) {
        self.outcomes = outcomes
    }

    func handle(_ request: URLRequest) throws -> (Data, URLResponse) {
        attempts += 1
        let outcome = outcomes.isEmpty ? .response(status: 500) : outcomes.removeFirst()
        switch outcome {
        case .networkError(let code):
            throw URLError(code)
        case .response(let status):
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: status,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            let body = status == 200
                ? #"{"ok":true,"data":{}}"#
                : #"{"ok":false,"error":"Unavailable"}"#
            return (Data(body.utf8), response)
        }
    }

    func attemptCount() -> Int {
        attempts
    }
}

private actor PolicyCancellationTransport {
    private var attempts = 0
    private var cancellations = 0

    func handle(_ request: URLRequest) async throws -> (Data, URLResponse) {
        attempts += 1
        do {
            try await Task.sleep(nanoseconds: .max)
            throw URLError(.unknown)
        } catch {
            if Task.isCancelled {
                cancellations += 1
            }
            throw error
        }
    }

    func state() -> (attempts: Int, cancellations: Int) {
        (attempts, cancellations)
    }
}
