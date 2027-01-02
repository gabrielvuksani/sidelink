import Foundation

extension APIClient {
    /// What became of something that was sent with this key. Nil when the computer has nothing for it.
    /// An older computer does not know this address and says that it is not found.
    func findInstallJob(baseURL: String, token: String, key: String) async throws -> InstallJobDetailDTO? {
        guard let url = helperURL(baseURL: baseURL, pathComponents: ["api", "helper", "jobs", "by-key", key]) else {
            throw HelperAPIError.invalidURL
        }
        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "x-sidelink-helper-token")

        let (data, response) = try await perform(request, policy: .foregroundLiveness, mayRepeat: true)
        guard let http = response as? HTTPURLResponse else {
            throw HelperAPIError.server("Your computer sent no proper answer. Try again.")
        }
        switch http.statusCode {
        case 200 ... 299:
            let envelope = try JSONDecoder().decode(APIEnvelope<InstallJobDetailDTO>.self, from: data)
            guard envelope.ok else { throw HelperAPIError.server(envelope.error ?? "Your computer could not look for this.") }
            return envelope.data
        case 401: throw HelperAPIError.unauthorized
        case 404: throw HelperAPIError.notFound("SideLink on your computer is too old to say what became of this.")
        default: throw commandRejection(statusCode: http.statusCode, data: data, fallbackMessage: "Your computer could not look for this.")
        }
    }
}
