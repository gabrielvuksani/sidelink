import Foundation

extension APIClient {
    func fetchDailyOperations(baseURL: String, token: String) async throws -> DailyOperationsSnapshotDTO {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "today"]) else {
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
        if http.statusCode == 404 {
            throw HelperAPIError.notFound("SideLink on your computer is too old for Today.")
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw refusal(data: data, fallbackMessage: "Could not load Today.")
        }

        return try decodeEnvelope(DailyOperationsSnapshotDTO.self, from: data)
    }

    func cancelInstallJob(
        baseURL: String,
        token: String,
        jobId: String,
        expectedRevision: Int,
        expectedUpdatedAt: String
    ) async throws {
        guard let url = helperURL(
            baseURL: baseURL,
            pathComponents: ["api", "helper", "jobs", jobId, "commands", "cancel"]
        ) else {
            throw HelperAPIError.invalidURL
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        request.httpBody = try JSONEncoder().encode(InstallJobCommandVersionBody(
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
                    fallbackMessage: "Your computer did not cancel this."
                )
            }
            throw HelperAPIError.server("Your computer did not say whether it cancelled this.")
        }

        guard let envelope = try? JSONDecoder().decode(HelperCommandErrorEnvelope.self, from: data) else {
            throw HelperAPIError.server("Your computer did not say whether it cancelled this.")
        }
        if !envelope.ok {
            throw commandRejection(
                statusCode: http.statusCode,
                data: data,
                fallbackMessage: "Your computer did not cancel this."
            )
        }
    }

    /// Turns automatic renewal on or off on the computer, and returns what is saved there.
    /// Sent once and only right now, so a change never arrives long after the person made it.
    func setAutomaticRenewal(baseURL: String, token: String, isOn: Bool) async throws -> Bool {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "automatic-renewal"]) else {
            throw HelperAPIError.invalidURL
        }
        struct Setting: Codable { let enabled: Bool }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")
        request.httpBody = try JSONEncoder().encode(Setting(enabled: isOn))

        let (data, response) = try await perform(request, policy: .foregroundLiveness, mayRepeat: false)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        if http.statusCode == 401 {
            throw HelperAPIError.unauthorized
        }
        if (400 ... 499).contains(http.statusCode) {
            throw commandRejection(statusCode: http.statusCode, data: data, fallbackMessage: "Your computer did not change this.")
        }
        guard (200 ... 299).contains(http.statusCode) else {
            throw HelperAPIError.server("Your computer did not say whether it changed this.")
        }
        return try decodeEnvelope(Setting.self, from: data).enabled
    }
}
