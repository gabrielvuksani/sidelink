import Foundation
import XCTest
@testable import SidelinkHelper

/// A made-up computer. It answers as it is told, writes down what it is asked, and can keep an answer back.
actor StandInComputer {
    struct Request: Sendable {
        let call: String
        let query: String
        let key: String?
        let body: [String: String]
    }

    enum Answer {
        case data(String)
        case refusal(Int, String)
        /// No code can be entered for that request any more.
        case over(String, code: String = "APPLE_AUTH_RESTART_REQUIRED")
        /// The request may have arrived. Nobody knows.
        case lost
        /// The same, in a way after which the phone may ask again for what is safe twice.
        case late
        /// Somebody on the phone does not wait for it any more.
        case cancelled
    }

    static let refused = "Not now."

    private(set) var requests: [Request] = []
    private var answers: [String: [Answer]] = [:]
    private var heldCalls: Set<String> = []
    private var waiting: [String: [(number: Int, answer: CheckedContinuation<Answer?, Never>)]] = [:]
    private var isDead = false
    private var isSilent = false

    /// More than one answer are given one after the other, and the last one stays. With the query behind it,
    /// such as "GET logs?level=error", a call answers only that.
    func answer(_ call: String, _ given: Answer...) { answers[call] = given }
    func die() { isDead = true }
    func live() { isDead = false }
    func stayUnresponsive() { isSilent = true }
    func hold(_ call: String) { heldCalls.insert(call) }

    func release(_ call: String) {
        heldCalls.remove(call)
        waiting.removeValue(forKey: call)?.forEach { $0.answer.resume(returning: nil) }
    }

    /// Answers one of the requests that are held, by its place among all of this call, the first one being 1.
    /// So a later request can have its answer first.
    func answerHeld(_ number: Int, of call: String, _ given: Answer) {
        guard let index = waiting[call]?.firstIndex(where: { $0.number == number }) else { return }
        waiting[call]?.remove(at: index).answer.resume(returning: given)
    }

    /// For another round with the same call.
    func forget(_ call: String) { requests.removeAll { $0.call == call } }

    func count(_ call: String) -> Int { requests.filter { $0.call == call }.count }
    func keys(_ call: String) -> [String?] { requests.filter { $0.call == call }.map(\.key) }
    func bodies(_ call: String) -> [[String: String]] { requests.filter { $0.call == call }.map(\.body) }

    func handle(_ request: URLRequest) async throws -> (Data, URLResponse) {
        var path = (request.url?.path ?? "").replacingOccurrences(of: "/api/helper/", with: "")
        // Nobody knows the key before, so what is asked with it is one call.
        if path.hasPrefix("jobs/by-key/") { path = "jobs/by-key" }
        let call = "\(request.httpMethod ?? "GET") \(path)"
        let query = request.url?.query.map { "\(call)?\($0)" } ?? call
        let body = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?.compactMapValues { $0 as? String }
        requests.append(Request(call: call, query: query, key: request.value(forHTTPHeaderField: "Idempotency-Key"), body: body ?? [:]))
        if isSilent {
            try await Task.sleep(nanoseconds: 3_600_000_000_000)
        }
        var held: Answer?
        for name in Set([call, query]) where heldCalls.contains(name) {
            let number = requests.filter { name == query ? $0.query == query : $0.call == name }.count
            held = await withCheckedContinuation { waiting[name, default: []].append((number, $0)) }
        }
        // As on a real network, nothing arrives for somebody who has left.
        if Task.isCancelled { throw URLError(.cancelled) }
        if isDead { return respond(request, 400, #"{"ok":false,"error":"\#(Self.refused)"}"#) }
        let name = answers[query] == nil ? call : query
        guard var given = answers[name], let first = given.first else {
            guard let held else { return immediateFullRefreshResponse(for: request, token: "test-token") }
            return try give(held, to: request)
        }
        if held == nil, given.count > 1 {
            given.removeFirst()
            answers[name] = given
        }
        return try give(held ?? first, to: request)
    }

    private func give(_ next: Answer, to request: URLRequest) throws -> (Data, URLResponse) {
        switch next {
        case .data(let json): return respond(request, 200, #"{"ok":true,"data":\#(json)}"#)
        case .refusal(let status, let words): return respond(request, status, #"{"ok":false,"error":"\#(words)"}"#)
        case .over(let words, let code): return respond(request, 401, #"{"ok":false,"code":"\#(code)","error":"\#(words)","data":null}"#)
        case .lost: throw URLError(.badServerResponse)
        case .late: throw URLError(.timedOut)
        case .cancelled: throw URLError(.cancelled)
        }
    }

    private func respond(_ request: URLRequest, _ status: Int, _ json: String) -> (Data, URLResponse) {
        (Data(json.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!)
    }

    // MARK: - What it has

    static func account(_ id: String, status: String = "active") -> String {
        #"{"id":"\#(id)","appleId":"\#(id)@example.com","teamId":"T","teamName":"Team","accountType":"free","status":"\#(status)"}"#
    }

    static func device(_ id: String, _ name: String) -> String {
        #"{"id":"\#(id)","name":"\#(name)","connection":"online","transport":"usb"}"#
    }

    static func file(_ id: String, name: String = "App.ipa", bundleId: String = "com.example.app", version: String = "1.0") -> String {
        #"{"id":"\#(id)","originalName":"\#(name)","bundleName":"Made-Up App","bundleId":"\#(bundleId)","bundleShortVersion":"\#(version)","warnings":[]}"#
    }

    static func app(_ id: String, on device: String, status: String = "active", bundleId: String = "com.example.app", extra: String = "") -> String {
        """
        {"id":"\(id)","status":"\(status)","bundleId":"\(bundleId)","originalBundleId":"\(bundleId)","appName":"Made-Up App","appVersion":"1.0","deviceUdid":"\(device)",
         "accountId":"one","installedAt":"2026-01-01T00:00:00.000Z","expiresAt":"2099-01-01T00:00:00.000Z","refreshCount":0\(extra)}
        """
    }

    static func job(_ id: String, _ status: String, operation: String = "install", outcome: String = "null") -> String {
        """
        {"id":"\(id)","title":"Made-Up App","detail":"Detail","operation":"\(operation)","status":"\(status)","currentStep":null,"steps":[],"revision":1,
         "createdAt":"2026-07-20T12:00:00.000Z","updatedAt":"2026-07-20T12:01:00.000Z","eligibleCommands":[],"outcome":\(outcome)}
        """
    }

    static func renewal(_ id: String) -> String {
        """
        {"installedAppId":"\(id)","bundleId":"com.example.\(id)","appName":"App \(id)","deviceUdid":"a","expiresAt":"2026-07-21T12:00:00.000Z","isExpired":false,
         "needsRefresh":true,"isDue":true,"automaticRenewal":true,"mayRenewInBackground":true,"msUntilExpiry":3600000,"refreshInProgress":false}
        """
    }

    static func source(_ name: String, apps: String) -> String {
        #"{"id":"\#(name)","name":"\#(name)","url":"https://example.com/\#(name).json","enabled":true,"isBuiltIn":false,"appCount":1,"createdAt":"","cachedManifest":{"name":"\#(name)","apps":[\#(apps)]}}"#
    }

    static func sourceApp(version: String, link: String = "https://example.com/app.ipa", bundleId: String = "com.example.app") -> String {
        #"{"name":"Made-Up App","bundleIdentifier":"\#(bundleId)","version":"\#(version)","downloadURL":"\#(link)"}"#
    }
}

@MainActor
extension XCTestCase {
    /// Paired with the made-up computer. The real keychain is not touched.
    func pairedModel(_ computer: StandInComputer, foregroundDeadline: TimeInterval = 8) -> HelperViewModel {
        let model = unpairedModel(computer, foregroundDeadline: foregroundDeadline)
        model.replacePairingIdentity(baseURL: "http://127.0.0.1:4010", token: "test-token")
        return model
    }

    func unpairedModel(_ computer: StandInComputer, foregroundDeadline: TimeInterval = 8) -> HelperViewModel {
        for key in ["backendURL", PairingCredentialStorage.baseURLKey, "helperToken", PairingCredentialStorage.revocationTombstonesKey, "mustPairAgainAfterUpdate", UnansweredOrders.storageKey] {
            UserDefaults.standard.removeObject(forKey: key)
        }
        let credentials = LifecyclePairingCredentialStore()
        let model = HelperViewModel(
            api: APIClient(transport: { try await computer.handle($0) }, foregroundDeadline: foregroundDeadline),
            sseClient: LifecycleSSEStream(),
            loadStoredPairingIdentity: credentials.load,
            storePairingIdentity: credentials.store,
            revokeStoredPairingIdentity: credentials.revoke,
            startLongLivedServices: false
        )
        model.clearPairing()
        model.backendURL = "http://127.0.0.1:4010"
        return model
    }

    func eventually(_ what: String, file: StaticString = #filePath, line: UInt = #line, _ condition: () async -> Bool) async throws {
        for _ in 0 ..< 400 {
            if await condition() { return }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTFail("Never happened: \(what)", file: file, line: line)
    }

    func decoded<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }
}

extension HelperViewModel {
    /// A code that is open for the pairing that is there now. Nothing ends the ones that are.
    func open(_ code: PendingAppleAuthContext?) {
        guard var code else { return appleCodes = [] }
        code.pairing = code.pairing ?? currentPairingIdentity()
        openAppleCode(code)
    }
}
