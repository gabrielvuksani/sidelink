import Foundation
import XCTest

/// The public version on the computer, as it really answers. It knows nothing that is newer than itself, and says to
/// those addresses what its website says to somebody without a login.
actor PublicComputer: AnyComputer {
    private var recording: [String: Any]
    private let missing: String
    private(set) var requests: [String] = []
    private var isAway = false
    private var isUpdated = false
    private var refused: String?
    private var token = "test-token"

    init(hasLogin: Bool) throws {
        let file = URL(fileURLWithPath: #filePath).appendingPathComponent("../../../../tests/public-computer.json").standardizedFileURL
        recording = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
        missing = hasLogin ? "missing" : "missingBeforeLogin"
    }

    func commands() -> [String] { requests.filter { !$0.hasPrefix("GET") } }
    func forgetThePhone() { token = "another" }
    func goAway() { isAway = true }
    func comeBack() { isAway = false }
    /// Somebody quits it, updates it and opens it again.
    func update() { isUpdated = true; isAway = false }
    /// Nothing was ever installed from it. That is how most people have it.
    func hasNoTasks() { answerList("jobs", []) }
    func refuse(_ address: String) { refused = address }

    private func answerList(_ address: String, _ list: [Any]) {
        var answers = recording["answers"] as! [String: Any]
        answers[address] = ["ok": true, "data": list]
        recording["answers"] = answers
    }

    /// The computer of today says it with a 404 when an app is newer than it.
    func sayMissing(_ status: Int, _ body: String) throws {
        recording["missing"] = ["status": status, "body": try JSONSerialization.jsonObject(with: Data(body.utf8))]
    }

    func everythingItSaid() throws -> [(String, Data)] {
        let refusals = ["missing", "missingBeforeLogin", "wrongToken"].map { ($0, (recording[$0] as! [String: Any])["body"]!) }
        let answers = (recording["answers"] as! [String: Any]).map { ($0.key, $0.value) }
        return try (refusals + answers).map { ($0.0, try JSONSerialization.data(withJSONObject: $0.1)) }
    }

    func handle(_ request: URLRequest) throws -> (Data, URLResponse) {
        let address = request.url!.path.replacingOccurrences(of: "/api/helper/", with: "")
        let method = request.httpMethod ?? "GET"
        requests.append("\(method) \(address)")
        // Not one of the errors the phone tries again after, so the tests do not have to wait.
        if isAway { throw URLError(.badServerResponse) }
        if address == refused {
            return (Data(#"{"ok":false,"error":"Not now."}"#.utf8), HTTPURLResponse(url: request.url!, statusCode: 400, httpVersion: nil, headerFields: nil)!)
        }
        if isUpdated, let new = ["jobs/by-key/k": "null", "automatic-renewal": #"{"enabled":true}"#][address] {
            return (Data(#"{"ok":true,"data":\#(new)}"#.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        if isUpdated { return immediateFullRefreshResponse(for: request, token: "test-token") }
        let answers = recording["answers"] as! [String: Any]
        let said: (status: Int, body: Any)
        if request.value(forHTTPHeaderField: "x-sidelink-helper-token") != token {
            said = refusal("wrongToken")
        } else if method == "GET", let body = answers[address] {
            said = (200, body)
        } else {
            said = refusal(missing)
        }
        return try (
            JSONSerialization.data(withJSONObject: said.body),
            HTTPURLResponse(url: request.url!, statusCode: said.status, httpVersion: nil, headerFields: nil)!
        )
    }

    private func refusal(_ name: String) -> (Int, Any) {
        let refusal = recording[name] as! [String: Any]
        return (refusal["status"] as! Int, refusal["body"]!)
    }
}
