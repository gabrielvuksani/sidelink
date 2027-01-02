import Foundation

enum HelperAPIError: LocalizedError {
    case invalidURL
    case unauthorized
    case notFound(String)
    case commandRejected(statusCode: Int, code: String?, message: String)
    case appleRefused(AppleRefusal)
    case server(String)
    case decoding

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
        }
    }
}

extension Error {
    /// The computer said no, or nothing was sent, so nothing was started. After anything else it may have been.
    var isRefusal: Bool {
        switch self as? HelperAPIError {
        case .commandRejected(let statusCode, _, _): return (400 ..< 500).contains(statusCode) && statusCode != 408
        case .invalidURL, .unauthorized, .notFound: return true
        case .appleRefused, .server, .decoding, nil: return false
        }
    }
}

private struct RefreshRequestBody: Encodable {
    let installId: String
    /// Set when nobody pressed a button, so the computer can refuse it while automatic renewal is off.
    let inBackground: Bool?
}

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
    let requestId: String?
    let expectedRevision: Int
    let expectedUpdatedAt: String
}

struct APIClient: Sendable {
    enum RequestPolicy: Sendable {
        case resilient
        case foregroundLiveness
        /// An app file is on its way, which can take long in both directions.
        case appFile
        /// The computer asks Apple before it answers.
        case apple
    }

    typealias Transport = @Sendable (URLRequest) async throws -> (Data, URLResponse)
    /// Sends the file as the body of the request.
    typealias FileTransport = @Sendable (URLRequest, URL) async throws -> (Data, URLResponse)

    private struct RequestOutput: @unchecked Sendable {
        let data: Data
        let response: URLResponse
    }

    private static let defaultForegroundDeadline: TimeInterval = 8
    private let resilientTransport: Transport
    private let foregroundTransport: Transport
    private let appFileTransport: Transport
    private let appleTransport: Transport
    private let uploadTransport: FileTransport
    private let foregroundDeadline: TimeInterval

    init() {
        let resilientConfiguration = URLSessionConfiguration.default
        resilientConfiguration.timeoutIntervalForRequest = 30
        resilientConfiguration.timeoutIntervalForResource = 300
        resilientConfiguration.waitsForConnectivity = true
        let resilientSession = URLSession(configuration: resilientConfiguration)

        let foregroundConfiguration = URLSessionConfiguration.default
        foregroundConfiguration.timeoutIntervalForRequest = Self.defaultForegroundDeadline
        foregroundConfiguration.timeoutIntervalForResource = Self.defaultForegroundDeadline
        foregroundConfiguration.waitsForConnectivity = false
        let foregroundSession = URLSession(configuration: foregroundConfiguration)

        resilientTransport = { request in
            try await resilientSession.data(for: request)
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
        let appleSession = URLSession(configuration: Self.appleConfiguration)
        appleTransport = { request in
            try await BackgroundTime.keep { try await appleSession.data(for: request) }
        }
        foregroundDeadline = Self.defaultForegroundDeadline
    }

    /// As long as the computer can need: the first time it fetches a part from Apple, which can take five minutes, and
    /// then it asks several things one after the other. Until it has answered, nothing comes.
    static var appleConfiguration: URLSessionConfiguration {
        let configuration = URLSessionConfiguration.default
        configuration.timeoutIntervalForRequest = 8 * 60
        configuration.timeoutIntervalForResource = 8 * 60
        return configuration
    }

    init(
        transport: @escaping Transport,
        uploadTransport: FileTransport? = nil,
        appleTransport: Transport? = nil,
        foregroundDeadline: TimeInterval = Self.defaultForegroundDeadline
    ) {
        resilientTransport = transport
        foregroundTransport = transport
        appFileTransport = transport
        self.appleTransport = appleTransport ?? transport
        self.uploadTransport = uploadTransport ?? { request, _ in try await transport(request) }
        self.foregroundDeadline = foregroundDeadline
    }

    /// Each request says itself whether it may go out again when no good answer came. Only a read may, and a command
    /// with a key, because the computer does the same key once. What can reach Apple only goes out by a press.
    func perform(
        _ request: URLRequest,
        policy: RequestPolicy = .resilient,
        mayRepeat: Bool
    ) async throws -> (Data, URLResponse) {
        let output: RequestOutput
        switch policy {
        case .resilient:
            output = try await performAttempts(request, policy: policy, mayRepeat: mayRepeat, transport: resilientTransport)
        case .foregroundLiveness:
            output = try await performWithForegroundDeadline(request, mayRepeat: mayRepeat)
        case .appFile:
            output = try await performAttempts(request, policy: policy, mayRepeat: mayRepeat, transport: appFileTransport)
        case .apple:
            output = try await performAttempts(request, policy: policy, mayRepeat: mayRepeat, transport: appleTransport)
        }
        return (output.data, output.response)
    }

    private func performWithForegroundDeadline(_ request: URLRequest, mayRepeat: Bool) async throws -> RequestOutput {
        try await withThrowingTaskGroup(of: RequestOutput.self) { group in
            group.addTask {
                try await performAttempts(request, policy: .foregroundLiveness, mayRepeat: mayRepeat, transport: foregroundTransport)
            }
            group.addTask {
                let nanoseconds = UInt64(max(0, foregroundDeadline) * 1_000_000_000)
                try await Task.sleep(nanoseconds: nanoseconds)
                throw URLError(.timedOut)
            }
            defer { group.cancelAll() }
            guard let output = try await group.next() else {
                throw URLError(.timedOut)
            }
            return output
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
            if Task.isCancelled {
                throw CancellationError()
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
                if !isTransientNetworkError(error) || attempts >= maxAttempts {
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

    private func isTransientNetworkError(_ error: Error) -> Bool {
        guard let urlError = error as? URLError else {
            return true
        }

        switch urlError.code {
        case .timedOut,
             .networkConnectionLost,
             .notConnectedToInternet,
             .cannotFindHost,
             .cannotConnectToHost,
             .dnsLookupFailed,
             .resourceUnavailable,
             .internationalRoamingOff,
             .callIsActive,
             .dataNotAllowed:
            return true
        default:
            return false
        }
    }

    private func retryDelayNs(forAttempt attempt: Int, policy: RequestPolicy) -> UInt64 {
        switch policy {
        case .resilient, .appFile, .apple:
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
    private func refusal(data: Data, fallbackMessage: String) -> HelperAPIError {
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

        let (data, response) = try await perform(request, mayRepeat: true)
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
        requestId: String?,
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
            requestId: requestId,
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

        let (data, response) = try await perform(request, mayRepeat: true)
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
        let (data, response) = try await uploadTransport(request, body)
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

        let (data, response) = try await perform(request, mayRepeat: true)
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

        let (data, response) = try await perform(request, policy: .apple, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw appleRefusal(statusCode: http.statusCode, data: data, fallbackMessage: "Signing in to Apple did not work.")
        }

        return try decodeEnvelope(HelperAppleAuthPayloadDTO.self, from: data)
    }

    /// From here on `requestId` is the request on the screen. When that one has ended, nothing goes to Apple.
    func submitAppleAccount2FA(baseURL: String, token: String, appleId: String, password: String, code: String, requestId: String?) async throws -> AccountDTO {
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
        ].merging(requestId.map { ["requestId": $0] } ?? [:]) { _, new in new })

        let (data, response) = try await perform(request, policy: .apple, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw appleRefusal(statusCode: http.statusCode, data: data, fallbackMessage: "The code was not accepted.")
        }

        return try decodeEnvelope(AccountDTO.self, from: data)
    }

    /// Both ask Apple for another code and return what is known about it. An older computer says nothing.
    func requestAppleSMS(baseURL: String, token: String, appleId: String, requestId: String?, phoneId: Int) async throws -> HelperAppleAuthPayloadDTO? {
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
        ].merging(requestId.map { ["requestId": $0] } ?? [:]) { _, new in new })

        let (data, response) = try await perform(request, policy: .apple, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw appleRefusal(statusCode: http.statusCode, data: data, fallbackMessage: "The SMS was not sent.")
        }
        return try? decodeEnvelope(HelperAppleAuthPayloadDTO.self, from: data)
    }

    func requestNewAppleCode(baseURL: String, token: String, appleId: String, requestId: String?) async throws -> HelperAppleAuthPayloadDTO? {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "apple", "2fa", "resend"]) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        request.httpBody = try JSONEncoder().encode(["appleId": appleId].merging(requestId.map { ["requestId": $0] } ?? [:]) { _, new in new })

        let (data, response) = try await perform(request, policy: .apple, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw appleRefusal(statusCode: http.statusCode, data: data, fallbackMessage: "Could not ask for a new code.")
        }
        return try? decodeEnvelope(HelperAppleAuthPayloadDTO.self, from: data)
    }

    /// The code this account waits for, or nothing when it is over. Somebody has it on a screen from now on, so it stays
    /// when the task that asked for it is cancelled. This asks Apple for nothing.
    func openAppleCode(baseURL: String, token: String, accountId: String) async throws -> HelperAppleAuthPayloadDTO? {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "apple", "accounts", accountId, "code-request"]) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        // Somebody looks at the sheet meanwhile, and the code that is open there waits for this.
        let (data, response) = try await perform(request, policy: .foregroundLiveness, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw appleRefusal(statusCode: http.statusCode, data: data, fallbackMessage: "Could not open the code.")
        }
        return try JSONDecoder().decode(APIEnvelope<HelperAppleAuthPayloadDTO>.self, from: data).data
    }

    /// The same by the request itself, because its account may not be saved yet. Nothing when the computer does not say.
    /// Throws only when it does not know this phone any more.
    func appleCodeState(baseURL: String, token: String, requestId: String) async throws -> AppleCodeStateDTO? {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "apple", "code-requests", requestId]) else { return nil }
        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        guard let (data, response) = try? await perform(request, mayRepeat: true), let status = (response as? HTTPURLResponse)?.statusCode else { return nil }
        if status == 401 { throw HelperAPIError.unauthorized }
        return status == 200 ? try? decodeEnvelope(AppleCodeStateDTO.self, from: data) : nil
    }

    func reauthenticateAppleAccount(baseURL: String, token: String, accountId: String) async throws -> HelperAppleAuthPayloadDTO {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "apple", "accounts", accountId, "reauth"]) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, policy: .apple, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw appleRefusal(statusCode: http.statusCode, data: data, fallbackMessage: "Signing in to Apple did not work.")
        }

        return try decodeEnvelope(HelperAppleAuthPayloadDTO.self, from: data)
    }

    func submitAppleAccountReauth2FA(baseURL: String, token: String, accountId: String, code: String, requestId: String?) async throws -> AccountDTO {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "apple", "accounts", accountId, "reauth", "2fa"]) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        request.httpBody = try JSONEncoder().encode(["code": code].merging(requestId.map { ["requestId": $0] } ?? [:]) { _, new in new })

        let (data, response) = try await perform(request, policy: .apple, mayRepeat: false)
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
