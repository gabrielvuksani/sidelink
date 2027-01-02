import Foundation

enum HelperAPIError: LocalizedError {
    case invalidURL
    case unauthorized
    case notFound(String)
    case commandRejected(statusCode: Int, code: String?, message: String)
    case appleRefused(AppleRefusal)
    case server(String)
    case decoding
    /// Something else answered at the address of the computer, and not in SideLink's form: the login page of a Wi-Fi, a
    /// router or another program. That says nothing about SideLink there.
    case notSideLink(statusCode: Int)
    /// It never left this phone: whoever asked has left, or the pairing it was for is over.
    case notSent

    var errorDescription: String? {
        switch self {
        case .invalidURL:
            return "This address does not work. Check it."
        case .unauthorized:
            return "Your computer does not know this device any more. Pair again."
        case .notFound(let message):
            return message
        case .commandRejected(_, _, let message):
            return message
        case .appleRefused(let refusal):
            return refusal.message
        case .server(let message):
            return message
        case .decoding:
            return "SideLink could not read the answer of your computer. Update SideLink on both."
        case .notSideLink:
            return "Something other than SideLink answered, such as the login page of a Wi-Fi. Check the network."
        case .notSent:
            return "This was not sent to your computer."
        }
    }
}

private struct RefreshRequestBody: Encodable {
    let installId: String
    /// Set when nobody pressed a button, so the computer can refuse it while automatic renewal is off.
    let inBackground: Bool?
}

/// SideLink's own form. Every version puts `ok` into every answer, so what comes without it is from somebody else.
struct HelperCommandErrorEnvelope: Decodable {
    let ok: Bool
    let code: String?
    let error: String?
}

/// What the computer answers when Apple refused, and what is left of the request for a code.
struct AppleRefusal: Decodable {
    let code: String?
    let message: String
    /// The request when it is still open.
    let request: HelperAppleAuthPayloadDTO?
    /// Only a new sign-in helps then.
    let isOver: Bool

    private enum CodingKeys: String, CodingKey {
        case code, error, data
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        code = try container.decodeIfPresent(String.self, forKey: .code)
        message = try container.decode(String.self, forKey: .error)
        request = try container.decodeIfPresent(HelperAppleAuthPayloadDTO.self, forKey: .data)
        // An older computer leaves "data" out and has only this code for it.
        isOver = code == "APPLE_AUTH_RESTART_REQUIRED" || (container.contains(.data) && request == nil)
    }
}

struct InstallJobCommandVersionBody: Encodable {
    let expectedRevision: Int
    let expectedUpdatedAt: String
}

struct InstallJobTwoFABody: Encodable {
    let code: String
    let expectedRevision: Int
    let expectedUpdatedAt: String
}

struct APIClient: Sendable {
    enum RequestPolicy: Sendable {
        case resilient
        case foregroundLiveness
        /// An app file is on its way, which can take long in both directions.
        case appFile
    }

    typealias Transport = @Sendable (URLRequest) async throws -> (Data, URLResponse)
    /// Sends the file as the body of the request.
    typealias FileTransport = @Sendable (URLRequest, URL) async throws -> (Data, URLResponse)

    private struct RequestOutput: @unchecked Sendable {
        let data: Data
        let response: URLResponse
    }

    private static let defaultForegroundDeadline: TimeInterval = 8
    private static let tokenHeader = "x-sidelink-helper-token"
    private let resilientTransport: Transport
    private let commandTransport: Transport
    private let foregroundTransport: Transport
    private let appFileTransport: Transport
    private let uploadTransport: FileTransport
    private let foregroundDeadline: TimeInterval
    private var stillCounts: @Sendable (_ address: URL, _ token: String) async -> Bool = { _, _ in true }
    private var hearsAge: @Sendable (_ isTooOld: Bool, _ turn: UInt64, _ address: URL, _ token: String) async -> Void = { _, _, _, _ in }

    init() {
        let resilientSession = URLSession(configuration: Self.configuration(waits: true))
        let commandSession = URLSession(configuration: Self.configuration(waits: false))

        let foregroundConfiguration = URLSessionConfiguration.default
        foregroundConfiguration.timeoutIntervalForRequest = Self.defaultForegroundDeadline
        foregroundConfiguration.timeoutIntervalForResource = Self.defaultForegroundDeadline
        foregroundConfiguration.waitsForConnectivity = false
        let foregroundSession = URLSession(configuration: foregroundConfiguration)

        resilientTransport = { request in
            try await resilientSession.data(for: request)
        }
        commandTransport = { request in
            try await commandSession.data(for: request)
        }
        foregroundTransport = { request in
            try await foregroundSession.data(for: request)
        }

        let appFileConfiguration = URLSessionConfiguration.default
        // The computer gives up on a link after 120 seconds, and it reads a large file before it answers.
        appFileConfiguration.timeoutIntervalForRequest = 180
        // 2 GB over slow Wi-Fi.
        appFileConfiguration.timeoutIntervalForResource = 2 * 60 * 60
        let appFileSession = URLSession(configuration: appFileConfiguration)
        appFileTransport = { request in
            try await appFileSession.data(for: request)
        }
        uploadTransport = { request, file in
            try await appFileSession.upload(for: request, fromFile: file)
        }
        foregroundDeadline = Self.defaultForegroundDeadline
    }

    /// A read can wait for the network. What somebody has pressed goes now or not at all, because minutes later it may
    /// not be right any more.
    static func configuration(waits: Bool) -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.default
        configuration.timeoutIntervalForRequest = 30
        configuration.timeoutIntervalForResource = 300
        configuration.waitsForConnectivity = waits
        return configuration
    }

    init(
        transport: @escaping Transport,
        commandTransport: Transport? = nil,
        uploadTransport: FileTransport? = nil,
        foregroundDeadline: TimeInterval = Self.defaultForegroundDeadline
    ) {
        resilientTransport = transport
        self.commandTransport = commandTransport ?? transport
        foregroundTransport = transport
        appFileTransport = transport
        self.uploadTransport = uploadTransport ?? { request, _ in try await transport(request) }
        self.foregroundDeadline = foregroundDeadline
    }

    /// The same, and what starts or changes something only leaves while this says that its pairing still counts.
    func sendingOnly(while stillCounts: @escaping @Sendable (_ address: URL, _ token: String) async -> Bool) -> APIClient {
        var copy = self
        copy.stillCounts = stillCounts
        return copy
    }

    /// The same, and it says what an answer tells about how old SideLink there is. `turn` is from when it was asked.
    func telling(age hearsAge: @escaping @Sendable (_ isTooOld: Bool, _ turn: UInt64, _ address: URL, _ token: String) async -> Void) -> APIClient {
        var copy = self
        copy.hearsAge = hearsAge
        return copy
    }

    /// Each request says itself whether it may go out again when no good answer came. Only a read may. Everything else
    /// starts or changes something, so it goes once, and only while its pairing still counts. `UnansweredOrders` sends
    /// what has a key again, because it has to know about each time.
    func perform(
        _ request: URLRequest,
        policy: RequestPolicy = .resilient,
        mayRepeat: Bool
    ) async throws -> (Data, URLResponse) {
        let asked = NewerAddresses.contains(request) ? await ReadClock.tick() : nil
        let output: RequestOutput
        switch policy {
        case .resilient:
            output = try await performAttempts(request, policy: policy, mayRepeat: mayRepeat, transport: mayRepeat ? resilientTransport : commandTransport)
        case .foregroundLiveness:
            output = try await performWithForegroundDeadline(request, mayRepeat: mayRepeat)
        case .appFile:
            output = try await performAttempts(request, policy: policy, mayRepeat: mayRepeat, transport: appFileTransport)
        }
        return try await checked(output, of: request, asked: asked)
    }

    /// The one place that says who answered and what a refusal is about. Behind it a 401 always means that this phone is
    /// not paired any more, and a 404 also that the computer does not have the address. Whatever is not in SideLink's form
    /// proves neither, and that nothing was done just as little.
    private func checked(_ output: RequestOutput, of request: URLRequest, asked: UInt64? = nil) async throws -> (Data, URLResponse) {
        // A source can be anywhere and has its own form. Only what is for the computer has the token, and pairing gets it.
        guard let url = request.url, let response = output.response as? HTTPURLResponse,
              request.value(forHTTPHeaderField: Self.tokenHeader) != nil || url.path.hasSuffix("/api/system/pair")
        else { return (output.data, output.response) }
        let said = try Self.form(of: output)
        let status = try await meaning(of: response.statusCode, code: said.code, request)
        if let asked, let token = request.value(forHTTPHeaderField: Self.tokenHeader), let isTooOld = NewerAddresses.isMissing(status: status, code: said.code) {
            await hearsAge(isTooOld, asked, url, token)
        }
        guard status != response.statusCode, let meant = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)
        else { return (output.data, response) }
        return (output.data, meant)
    }

    private static func form(of output: RequestOutput) throws -> HelperCommandErrorEnvelope {
        let status = (output.response as? HTTPURLResponse)?.statusCode ?? 0
        // Every version says with `ok` what it also says with the status.
        if let said = try? JSONDecoder().decode(HelperCommandErrorEnvelope.self, from: output.data), said.ok == (200 ... 299).contains(status) { return said }
        throw HelperAPIError.notSideLink(statusCode: status)
    }

    /// The last thing before something that starts or changes anything leaves. A pairing can end during every wait before.
    private func allowToLeave(_ request: URLRequest) async throws {
        guard !Task.isCancelled else { throw HelperAPIError.notSent }
        guard let url = request.url, let token = request.value(forHTTPHeaderField: Self.tokenHeader) else { return }
        guard await stillCounts(url, token), !Task.isCancelled else { throw HelperAPIError.notSent }
    }

    /// An address the computer does not have falls to the login of its website. That says 401, or 403 while nobody has
    /// made a login, and neither is about this phone. SideLink 0.8 on the computer does it for everything that is newer.
    /// Whether the computer still knows the phone it says at an address that every version has.
    private func meaning(of status: Int, code: String?, _ request: URLRequest) async throws -> Int {
        guard [401, 403].contains(status), let token = request.value(forHTTPHeaderField: Self.tokenHeader) else { return status }
        // What has a code comes from an address that is there, and is about something else, such as Apple.
        guard code == nil else { return 403 }
        guard let url = request.url, let start = url.path.range(of: "/api/helper/"),
              var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else { return status }
        parts.path = url.path[..<start.upperBound] + "config"
        parts.query = nil
        guard let known = parts.url, known.path != url.path else { return status }
        var question = URLRequest(url: known)
        question.setValue(token, forHTTPHeaderField: Self.tokenHeader)
        let answer = try await performWithForegroundDeadline(question, mayRepeat: true)
        _ = try Self.form(of: answer)
        switch (answer.response as? HTTPURLResponse)?.statusCode {
        case 200?:
            // Somebody else can say `ok` too, and does not have SideLink's settings.
            guard (try? JSONDecoder().decode(APIEnvelope<HelperConfigDTO>.self, from: answer.data))?.data != nil else { throw HelperAPIError.notSideLink(statusCode: 200) }
            return 404
        case 401?: return 401
        // Nobody knows which of both it is, and that is no reason to end a pairing.
        default: throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
    }

    private func performWithForegroundDeadline(_ request: URLRequest, mayRepeat: Bool) async throws -> RequestOutput {
        try await withThrowingTaskGroup(of: RequestOutput?.self) { group in
            group.addTask {
                try await performAttempts(request, policy: .foregroundLiveness, mayRepeat: mayRepeat, transport: foregroundTransport)
            }
            group.addTask {
                let nanoseconds = UInt64(max(0, foregroundDeadline) * 1_000_000_000)
                // When whoever asked has left, the other one says whether it was sent.
                guard (try? await Task.sleep(nanoseconds: nanoseconds)) != nil else { return nil }
                throw URLError(.timedOut)
            }
            defer { group.cancelAll() }
            while let ended = try await group.next() {
                if let output = ended { return output }
            }
            throw URLError(.timedOut)
        }
    }

    private func performAttempts(
        _ request: URLRequest,
        policy: RequestPolicy,
        mayRepeat: Bool,
        transport: Transport
    ) async throws -> RequestOutput {
        var attempts = 1
        var lastError: Error?
        let maxAttempts = mayRepeat ? (policy == .foregroundLiveness ? 2 : 3) : 1

        while attempts <= maxAttempts {
            if mayRepeat {
                try Task.checkCancellation()
            } else {
                try await allowToLeave(request)
            }
            do {
                let (data, response) = try await transport(request)
                if let http = response as? HTTPURLResponse,
                   shouldRetry(statusCode: http.statusCode),
                   attempts < maxAttempts {
                    try await Task.sleep(
                        nanoseconds: retryDelayNs(forAttempt: attempts, policy: policy)
                    )
                    attempts += 1
                    continue
                }
                return RequestOutput(data: data, response: response)
            } catch {
                lastError = error
                if Task.isCancelled {
                    throw error
                }
                if !error.mayPassByItself || attempts >= maxAttempts {
                    break
                }
                try await Task.sleep(
                    nanoseconds: retryDelayNs(forAttempt: attempts, policy: policy)
                )
                attempts += 1
            }
        }

        throw lastError ?? HelperAPIError.server("Your computer did not do this. Try again.")
    }

    private func shouldRetry(statusCode: Int) -> Bool {
        (500 ... 599).contains(statusCode)
    }

    private func retryDelayNs(forAttempt attempt: Int, policy: RequestPolicy) -> UInt64 {
        switch policy {
        case .resilient, .appFile:
            let seconds = min(pow(2.0, Double(attempt - 1)), 4)
            return UInt64(seconds * 1_000_000_000)
        case .foregroundLiveness:
            return 250_000_000
        }
    }

    func decodeEnvelope<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        try decodeAnswer(type, from: data).value
    }

    /// The same with what did not work, when the computer answered all the same.
    private func decodeAnswer<T: Decodable>(_ type: T.Type, from data: Data) throws -> (value: T, problem: String?) {
        let envelope = try JSONDecoder().decode(APIEnvelope<T>.self, from: data)
        if let value = envelope.data {
            return (value, envelope.problem)
        }
        throw HelperAPIError.server(envelope.error ?? "Your computer did not do this. Try again.")
    }

    /// What the paired computer said when it refused.
    func refusal(data: Data, fallbackMessage: String) -> HelperAPIError {
        let envelope = try? JSONDecoder().decode(HelperCommandErrorEnvelope.self, from: data)
        return .server(envelope?.error ?? fallbackMessage)
    }

    /// The same for a call that asks Apple. A 401 means this phone is not paired,
    /// unless it was Apple that refused.
    private func appleRefusal(statusCode: Int, data: Data, fallbackMessage: String) -> HelperAPIError {
        let refusal = try? JSONDecoder().decode(AppleRefusal.self, from: data)
        if let refusal, refusal.code?.hasPrefix("APPLE_") == true {
            return .appleRefused(refusal)
        }
        return statusCode == 401 ? .unauthorized : .server(refusal?.message ?? fallbackMessage)
    }

    func commandRejection(
        statusCode: Int,
        data: Data,
        fallbackMessage: String
    ) -> HelperAPIError {
        let envelope = try? JSONDecoder().decode(HelperCommandErrorEnvelope.self, from: data)
        return .commandRejected(
            statusCode: statusCode,
            code: envelope?.code,
            message: envelope?.error ?? fallbackMessage
        )
    }

    func helperURL(
        baseURL: String,
        pathComponents: [String],
        queryItems: [URLQueryItem] = []
    ) -> URL? {
        guard let base = URL(string: baseURL) else {
            return nil
        }

        let url = pathComponents.reduce(base) { partial, component in
            partial.appendingPathComponent(component)
        }

        guard !queryItems.isEmpty else {
            return url
        }

        var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        components?.queryItems = queryItems
        return components?.url
    }

    func fetchStatus(baseURL: String, token: String, deviceId: String?) async throws -> HelperStatusResponse {
        let queryItems = deviceId.map { [URLQueryItem(name: "deviceId", value: $0)] } ?? []
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "status"], queryItems: queryItems) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }

        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }

        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Your computer did not do this. Try again.")
        }

        do {
            return try JSONDecoder().decode(HelperStatusResponse.self, from: data)
        } catch {
            throw HelperAPIError.decoding
        }
    }

    func triggerRefresh(
        baseURL: String,
        token: String,
        installId: String,
        idempotencyKey: String,
        inBackground: Bool = false
    ) async throws -> RefreshJobReceiptDTO {
        guard let url = URL(string: baseURL + "/api/helper/refresh") else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        request.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key")
        request.httpBody = try JSONEncoder().encode(RefreshRequestBody(installId: installId, inBackground: inBackground ? true : nil))

        let (data, response) = try await perform(request, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }

        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        if http.statusCode == 404 {
            throw HelperAPIError.notFound("This is no longer in SideLink on your computer.")
        }

        guard (200 ... 299).contains(http.statusCode) else {
            throw commandRejection(statusCode: http.statusCode, data: data, fallbackMessage: "The renewal did not start.")
        }

        let decoder = JSONDecoder()
        if let envelope = try? decoder.decode(APIEnvelope<RefreshJobReceiptDTO>.self, from: data) {
            if let receipt = envelope.data {
                return receipt
            }
            if !envelope.ok {
                throw HelperAPIError.server(envelope.error ?? "The renewal did not start.")
            }
        }

        if let legacy = try? decoder.decode(LegacyRefreshAcceptanceDTO.self, from: data), legacy.ok {
            return RefreshJobReceiptDTO(disposition: "accepted", job: nil)
        }

        throw HelperAPIError.decoding
    }

    func refreshAll(baseURL: String, token: String) async throws -> RefreshAllResponseDTO {
        guard let url = URL(string: baseURL + "/api/helper/refresh-all") else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "The renewals did not start.")
        }

        return try decodeEnvelope(RefreshAllResponseDTO.self, from: data)
    }

    func pair(baseURL: String, code: String) async throws -> PairResponse {
        guard let url = URL(string: baseURL + "/api/system/pair") else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["code": code])

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await perform(request, policy: .foregroundLiveness, mayRepeat: false)
        } catch let error as URLError where error.code == .timedOut {
            throw HelperAPIError.server(
                "Your computer did not confirm the pairing. Make a new code there, then try again."
            )
        }
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }

        guard (200 ... 299).contains(http.statusCode) else {
            if let envelope = try? JSONDecoder().decode(APIEnvelope<PairResponse>.self, from: data),
               let message = envelope.error?.trimmingCharacters(in: .whitespacesAndNewlines),
               !message.isEmpty {
                throw HelperAPIError.server(message)
            }
            throw HelperAPIError.server("Pairing did not work.")
        }

        return try decodeEnvelope(PairResponse.self, from: data)
    }

    func fetchConfig(baseURL: String, token: String) async throws -> HelperConfigDTO {
        guard let url = URL(string: baseURL + "/api/helper/config") else {
            throw HelperAPIError.invalidURL
        }
        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Could not load the settings.")
        }

        return try decodeEnvelope(HelperConfigDTO.self, from: data)
    }

    func listAutoRefreshStates(baseURL: String, token: String) async throws -> [AutoRefreshStateDTO] {
        guard let url = URL(string: baseURL + "/api/helper/auto-refresh-states") else {
            throw HelperAPIError.invalidURL
        }
        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Could not load when apps are renewed.")
        }

        return try decodeEnvelope([AutoRefreshStateDTO].self, from: data)
    }

    func listAccounts(baseURL: String, token: String) async throws -> [AccountDTO] {
        guard let url = URL(string: baseURL + "/api/helper/accounts") else {
            throw HelperAPIError.invalidURL
        }
        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Could not load your Apple Accounts.")
        }

        return try decodeEnvelope([AccountDTO].self, from: data)
    }

    func listDevices(baseURL: String, token: String) async throws -> [DeviceDTO] {
        guard let url = URL(string: baseURL + "/api/helper/devices") else {
            throw HelperAPIError.invalidURL
        }
        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Your computer could not look for devices. Try again in a moment.")
        }

        return try decodeEnvelope([DeviceDTO].self, from: data)
    }

    func listIpas(baseURL: String, token: String) async throws -> [IpaArtifactDTO] {
        guard let url = URL(string: baseURL + "/api/helper/ipas") else {
            throw HelperAPIError.invalidURL
        }
        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Could not load your app files.")
        }

        return try decodeEnvelope([IpaArtifactDTO].self, from: data)
    }

    func listInstallJobs(
        baseURL: String,
        token: String,
        policy: RequestPolicy = .resilient
    ) async throws -> [InstallJobDetailDTO] {
        guard let url = URL(string: baseURL + "/api/helper/jobs") else {
            throw HelperAPIError.invalidURL
        }
        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, policy: policy, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Could not load Activity.")
        }

        return try decodeEnvelope([InstallJobDetailDTO].self, from: data)
    }

    func getInstallJob(
        baseURL: String,
        token: String,
        jobId: String,
        policy: RequestPolicy = .resilient
    ) async throws -> InstallJobDetailDTO {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "jobs", jobId]) else {
            throw HelperAPIError.invalidURL
        }
        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, policy: policy, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        if http.statusCode == 404 {
            throw HelperAPIError.notFound("This is no longer in SideLink on your computer.")
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Could not load this task.")
        }

        return try decodeEnvelope(InstallJobDetailDTO.self, from: data)
    }

    func getInstallJobLogs(
        baseURL: String,
        token: String,
        jobId: String,
        policy: RequestPolicy = .resilient
    ) async throws -> [InstallJobLogDTO] {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "jobs", jobId, "logs"]) else {
            throw HelperAPIError.invalidURL
        }
        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, policy: policy, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Could not load the log.")
        }

        return try decodeEnvelope([InstallJobLogDTO].self, from: data)
    }

    func submitInstallJob2FA(
        baseURL: String,
        token: String,
        jobId: String,
        code: String,
        expectedRevision: Int,
        expectedUpdatedAt: String
    ) async throws {
        guard let url = helperURL(
            baseURL: baseURL,
            pathComponents: ["api", "helper", "jobs", jobId, "commands", "2fa"]
        ) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        request.httpBody = try JSONEncoder().encode(InstallJobTwoFABody(
            code: code,
            expectedRevision: expectedRevision,
            expectedUpdatedAt: expectedUpdatedAt
        ))

        let (data, response) = try await perform(request, policy: .foregroundLiveness, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            if (400 ... 499).contains(http.statusCode) {
                throw commandRejection(
                    statusCode: http.statusCode,
                    data: data,
                    fallbackMessage: "Your computer did not take this code."
                )
            }
            throw HelperAPIError.server("Your computer did not say whether it got the code.")
        }
        guard let envelope = try? JSONDecoder().decode(HelperCommandErrorEnvelope.self, from: data) else {
            throw HelperAPIError.server("Your computer did not say whether it got the code.")
        }
        if !envelope.ok {
            throw commandRejection(
                statusCode: http.statusCode,
                data: data,
                fallbackMessage: "Your computer did not take this code."
            )
        }
    }

    func listInstalledApps(baseURL: String, token: String, deviceUdid: String?) async throws -> [InstalledAppDTO] {
        guard var components = URLComponents(string: baseURL + "/api/helper/apps") else {
            throw HelperAPIError.invalidURL
        }
        if let deviceUdid, !deviceUdid.isEmpty {
            components.queryItems = [URLQueryItem(name: "deviceUdid", value: deviceUdid)]
        }
        guard let url = components.url else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Could not load your apps.")
        }

        return try decodeEnvelope([InstalledAppDTO].self, from: data)
    }

    func deleteInstalledApp(baseURL: String, token: String, appId: String) async throws {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "apps", appId]) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "DELETE"
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Could not stop tracking this app.")
        }
    }

    func deactivateInstalledApp(baseURL: String, token: String, appId: String) async throws -> InstalledAppDTO {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "apps", appId, "deactivate"]) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "The app was not deactivated.")
        }

        return try decodeEnvelope(InstalledAppDTO.self, from: data)
    }

    func reactivateInstalledApp(
        baseURL: String,
        token: String,
        appId: String,
        idempotencyKey: String
    ) async throws -> InstallJobDTO {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "apps", appId, "reactivate"]) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        request.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key")

        let (data, response) = try await perform(request, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw commandRejection(statusCode: http.statusCode, data: data, fallbackMessage: "The reactivation did not start.")
        }

        return try decodeEnvelope(InstallJobDTO.self, from: data)
    }

    func listAllDeviceApps(baseURL: String, token: String, deviceUdid: String) async throws -> DeviceAppInventoryDTO {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "devices", deviceUdid, "all-apps"]) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Could not load what is on the device.")
        }

        return try decodeEnvelope(DeviceAppInventoryDTO.self, from: data)
    }

    func listLogs(baseURL: String, token: String, level: String? = nil, limit: Int = 200) async throws -> [HelperLogEntryDTO] {
        guard var components = URLComponents(string: baseURL + "/api/helper/logs") else {
            throw HelperAPIError.invalidURL
        }
        components.queryItems = [URLQueryItem(name: "limit", value: String(limit))]
        if let level, !level.isEmpty {
            components.queryItems?.append(URLQueryItem(name: "level", value: level))
        }
        guard let url = components.url else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        let (data, response) = try await perform(request, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Could not load the logs.")
        }

        return try decodeEnvelope([HelperLogEntryDTO].self, from: data)
    }

    /// `sync` is for "Check with Apple" alone. Older phone apps also sent it when a screen opened,
    /// so the computer signs in again for it only when it is told that somebody pressed.
    func listAppIds(baseURL: String, token: String, sync: Bool = false) async throws -> (value: [HelperAppIdDTO], problem: String?) {
        guard var components = URLComponents(string: baseURL + "/api/helper/app-ids") else {
            throw HelperAPIError.invalidURL
        }
        if sync {
            components.queryItems = [URLQueryItem(name: "sync", value: "true"), URLQueryItem(name: "signIn", value: "true")]
        }
        guard let url = components.url else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        let (data, response) = try await perform(request, mayRepeat: !sync)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Could not load your App IDs.")
        }
        return try decodeAnswer([HelperAppIdDTO].self, from: data)
    }

    func getAppIdUsage(baseURL: String, token: String) async throws -> [HelperAppIdUsageDTO] {
        guard let url = URL(string: baseURL + "/api/helper/app-ids/usage") else {
            throw HelperAPIError.invalidURL
        }
        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        let (data, response) = try await perform(request, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Could not load how many App IDs are new this week.")
        }
        return try decodeEnvelope([HelperAppIdUsageDTO].self, from: data)
    }

    func deleteAppId(baseURL: String, token: String, appId: String) async throws {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "app-ids", appId]) else {
            throw HelperAPIError.invalidURL
        }
        var request = URLRequest(url: url)
        request.httpMethod = "DELETE"
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        let (data, response) = try await perform(request, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw commandRejection(statusCode: http.statusCode, data: data, fallbackMessage: "The App ID was not deleted.")
        }
    }

    func listCertificates(baseURL: String, token: String) async throws -> [HelperCertificateDTO] {
        guard let url = URL(string: baseURL + "/api/helper/certificates") else {
            throw HelperAPIError.invalidURL
        }
        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        let (data, response) = try await perform(request, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Could not load your certificates.")
        }
        return try decodeEnvelope([HelperCertificateDTO].self, from: data)
    }

    func listTrustedSources(baseURL: String, token: String) async throws -> [TrustedSourceDTO] {
        guard let url = URL(string: baseURL + "/api/helper/trusted-sources") else {
            throw HelperAPIError.invalidURL
        }
        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        let (data, response) = try await perform(request, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Could not load the trusted sources.")
        }
        return try decodeEnvelope([TrustedSourceDTO].self, from: data)
    }

            func listSources(baseURL: String, token: String) async throws -> [HelperSourceDTO] {
                guard let url = URL(string: baseURL + "/api/helper/sources") else {
                    throw HelperAPIError.invalidURL
                }
                var request = URLRequest(url: url)
                request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
                let (data, response) = try await perform(request, mayRepeat: true)
                guard let http = response as? HTTPURLResponse else {
                    throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
                }
                if http.statusCode == 401 {
                    throw HelperAPIError.unauthorized
                }
                guard (200 ... 299).contains(http.statusCode) else {
                    throw refusal(data: data, fallbackMessage: "Could not load your sources.")
                }
                return try decodeEnvelope([HelperSourceDTO].self, from: data)
            }

            func addSource(baseURL: String, token: String, urlString: String) async throws {
                guard let url = URL(string: baseURL + "/api/helper/sources") else {
                    throw HelperAPIError.invalidURL
                }

                var request = URLRequest(url: url)
                request.httpMethod = "POST"
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
                request.httpBody = try JSONEncoder().encode(["url": urlString])

                let (data, response) = try await perform(request, mayRepeat: false)
                guard let http = response as? HTTPURLResponse else {
                    throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
                }
                if http.statusCode == 401 {
                    throw HelperAPIError.unauthorized
                }
                guard (200 ... 299).contains(http.statusCode) else {
                    throw refusal(data: data, fallbackMessage: "The source was not added.")
                }
            }

            func deleteSource(baseURL: String, token: String, sourceId: String) async throws {
                guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "sources", sourceId]) else {
                    throw HelperAPIError.invalidURL
                }

                var request = URLRequest(url: url)
                request.httpMethod = "DELETE"
                request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

                let (data, response) = try await perform(request, mayRepeat: false)
                guard let http = response as? HTTPURLResponse else {
                    throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
                }
                if http.statusCode == 401 {
                    throw HelperAPIError.unauthorized
                }
                guard (200 ... 299).contains(http.statusCode) else {
                    throw refusal(data: data, fallbackMessage: "The source was not removed.")
                }
            }

    /// The computer reads the source again.
    func refreshSource(baseURL: String, token: String, sourceId: String) async throws {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "sources", sourceId, "refresh"]) else {
            throw HelperAPIError.invalidURL
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        let (data, response) = try await perform(request, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 { throw HelperAPIError.unauthorized }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "The source did not load.")
        }
    }

    func importIpaFromURL(baseURL: String, token: String, urlString: String) async throws -> IpaArtifactDTO {
        guard let url = URL(string: baseURL + "/api/helper/ipas/import-url") else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        request.httpBody = try JSONEncoder().encode(["url": urlString])

        let (data, response) = try await perform(request, policy: .appFile, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "The app file was not imported.")
        }

        return try decodeEnvelope(IpaArtifactDTO.self, from: data)
    }

    /// The file goes from disk to disk, because it can be larger than the memory an app may use.
    func uploadIpa(baseURL: String, token: String, file: URL) async throws -> IpaArtifactDTO {
        guard let url = URL(string: baseURL + "/api/helper/ipas/upload") else {
            throw HelperAPIError.invalidURL
        }

        let boundary = "Boundary-\(UUID().uuidString)"
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let body = FileManager.default.temporaryDirectory.appendingPathComponent("upload-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: body) }
        try writeMultipartBody(to: body, boundary: boundary, file: file)
        // To write it can take long.
        try await allowToLeave(request)
        let (sent, answer) = try await uploadTransport(request, body)
        let (data, response) = try await checked(RequestOutput(data: sent, response: answer), of: request)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "The app file was not uploaded.")
        }

        return try decodeEnvelope(IpaArtifactDTO.self, from: data)
    }

    func startInstall(
        baseURL: String,
        token: String,
        ipaId: String,
        accountId: String,
        deviceUdid: String,
        idempotencyKey: String
    ) async throws -> InstallJobDTO {
        guard let url = URL(string: baseURL + "/api/helper/install") else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        request.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key")
        request.httpBody = try JSONEncoder().encode([
            "ipaId": ipaId,
            "accountId": accountId,
            "deviceUdid": deviceUdid,
        ])

        let (data, response) = try await perform(request, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw commandRejection(statusCode: http.statusCode, data: data, fallbackMessage: "The install did not start.")
        }

        return try decodeEnvelope(InstallJobDTO.self, from: data)
    }

    func fetchSourceManifest(urlString: String) async throws -> SourceManifestDTO {
        guard let url = URL(string: SidelinkSourceURLUtil.normalized(urlString)) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("SidelinkHelper/1.0", forHTTPHeaderField: "User-Agent")

        let (data, response) = try await perform(request, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        guard (200 ... 299).contains(http.statusCode) else {
            let body = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
            throw HelperAPIError.server(body?.isEmpty == false ? body! : "The source answered with an error (\(http.statusCode)).")
        }

        do {
            return try JSONDecoder().decode(SourceManifestDTO.self, from: data)
        } catch {
            throw HelperAPIError.server("This is not a source SideLink can read. It takes the same kind AltStore does.")
        }
    }

    func signInAppleAccount(baseURL: String, token: String, appleId: String, password: String) async throws -> HelperAppleAuthPayloadDTO {
        guard let url = URL(string: baseURL + "/api/helper/apple/signin") else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        request.httpBody = try JSONEncoder().encode([
            "appleId": appleId,
            "password": password,
        ])

        let (data, response) = try await perform(request, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw appleRefusal(statusCode: http.statusCode, data: data, fallbackMessage: "Signing in to Apple did not work.")
        }

        return try decodeEnvelope(HelperAppleAuthPayloadDTO.self, from: data)
    }

    func submitAppleAccount2FA(baseURL: String, token: String, appleId: String, password: String, code: String) async throws -> AccountDTO {
        guard let url = URL(string: baseURL + "/api/helper/apple/2fa") else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        request.httpBody = try JSONEncoder().encode([
            "appleId": appleId,
            "password": password,
            "code": code,
        ])

        let (data, response) = try await perform(request, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw appleRefusal(statusCode: http.statusCode, data: data, fallbackMessage: "The code was not accepted.")
        }

        return try decodeEnvelope(AccountDTO.self, from: data)
    }

    /// Both ask Apple for another code and return what is known about it. An older computer says nothing.
    func requestAppleSMS(baseURL: String, token: String, appleId: String, phoneId: Int) async throws -> HelperAppleAuthPayloadDTO? {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "apple", "2fa", "sms"]) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        request.httpBody = try JSONEncoder().encode([
            "appleId": appleId,
            "phoneId": String(phoneId),
        ])

        let (data, response) = try await perform(request, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw appleRefusal(statusCode: http.statusCode, data: data, fallbackMessage: "The SMS was not sent.")
        }
        return try? decodeEnvelope(HelperAppleAuthPayloadDTO.self, from: data)
    }

    func requestNewAppleCode(baseURL: String, token: String, appleId: String) async throws -> HelperAppleAuthPayloadDTO? {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "apple", "2fa", "resend"]) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        request.httpBody = try JSONEncoder().encode(["appleId": appleId])

        let (data, response) = try await perform(request, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw appleRefusal(statusCode: http.statusCode, data: data, fallbackMessage: "Could not ask for a new code.")
        }
        return try? decodeEnvelope(HelperAppleAuthPayloadDTO.self, from: data)
    }

    func reauthenticateAppleAccount(baseURL: String, token: String, accountId: String) async throws -> HelperAppleAuthPayloadDTO {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "apple", "accounts", accountId, "reauth"]) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw appleRefusal(statusCode: http.statusCode, data: data, fallbackMessage: "Signing in to Apple did not work.")
        }

        return try decodeEnvelope(HelperAppleAuthPayloadDTO.self, from: data)
    }

    func submitAppleAccountReauth2FA(baseURL: String, token: String, accountId: String, code: String) async throws -> AccountDTO {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "apple", "accounts", accountId, "reauth", "2fa"]) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        request.httpBody = try JSONEncoder().encode([
            "code": code,
        ])

        let (data, response) = try await perform(request, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw appleRefusal(statusCode: http.statusCode, data: data, fallbackMessage: "The code was not accepted.")
        }

        return try decodeEnvelope(AccountDTO.self, from: data)
    }

    /// What goes for good with this Apple Account. Nil when the computer does not have it any more.
    func describeRemoval(baseURL: String, token: String, accountId: String) async throws -> AccountRemovalDTO? {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "apple", "accounts", accountId, "removal"]) else {
            throw HelperAPIError.invalidURL
        }
        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        let (data, response) = try await perform(request, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        switch http.statusCode {
        case 200 ... 299: return try JSONDecoder().decode(APIEnvelope<AccountRemovalDTO>.self, from: data).data
        case 401: throw HelperAPIError.unauthorized
        // An older computer does not have this address.
        case 404: throw HelperAPIError.notFound("SideLink on your computer is too old to say this.")
        default: throw refusal(data: data, fallbackMessage: "Your computer did not say what goes with it.")
        }
    }

    func deleteAppleAccount(baseURL: String, token: String, accountId: String) async throws {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "apple", "accounts", accountId]) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "DELETE"
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "The Apple Account was not removed.")
        }
    }

    private func writeMultipartBody(to body: URL, boundary: String, file: URL) throws {
        let source = try FileHandle(forReadingFrom: file)
        defer { try? source.close() }
        guard FileManager.default.createFile(atPath: body.path, contents: nil) else { throw CocoaError(.fileWriteUnknown) }
        let target = try FileHandle(forWritingTo: body)
        defer { try? target.close() }

        let name = file.lastPathComponent.replacingOccurrences(of: "\"", with: "%22")
        let head = "--\(boundary)\r\nContent-Disposition: form-data; name=\"ipa\"; filename=\"\(name)\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        try target.write(contentsOf: Data(head.utf8))
        var isAtEnd = false
        while !isAtEnd {
            try Task.checkCancellation()
            // Without the pool every piece stays in memory until the end.
            try autoreleasepool {
                let piece = try source.read(upToCount: 1 << 20) ?? Data()
                isAtEnd = piece.isEmpty
                try target.write(contentsOf: piece)
            }
        }
        try target.write(contentsOf: Data("\r\n--\(boundary)--\r\n".utf8))
    }
}
