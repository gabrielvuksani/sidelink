import Foundation

// MARK: - IPA Acquisition

/// Both ways add exactly what the person chose to Library and give it back, so its page can open.
/// Nothing is installed before somebody presses Install there.
extension HelperViewModel {
    /// The same number as maxIpaFileSizeBytes on the computer.
    static let largestAppFile = 2_147_483_647

    func importFromURL() async -> IpaArtifactDTO? {
        let sent = importURL
        let raw = sent.trimmingCharacters(in: .whitespacesAndNewlines)
        let imported = await addToLibrary(for: "import an app file") {
            if raw.isEmpty { return "Enter a link to an app file first" }
            return isValidRemoteURL(raw) ? nil : "This is not a web address"
        } get: { identity in
            try await api.importIpaFromURL(baseURL: identity.baseURL, token: identity.token, urlString: raw)
        }
        // Somebody may have pasted the next link meanwhile.
        if imported != nil, importURL == sent { importURL = "" }
        return imported
    }

    func importFile(at file: URL) async -> IpaArtifactDTO? {
        await addToLibrary(for: "upload an app file") {
            guard file.pathExtension.lowercased() == "ipa" else { return "Choose an .ipa file" }
            guard let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > 0 else { return "This app file is empty" }
            return size > Self.largestAppFile ? "This file is too large. The limit is 2 GB" : nil
        } get: { identity in
            try await api.uploadIpa(baseURL: identity.baseURL, token: identity.token, file: file)
        }
    }

    private func addToLibrary(
        for action: String,
        findProblem: () throws -> String?,
        get: (PairingIdentity) async throws -> IpaArtifactDTO
    ) async -> IpaArtifactDTO? {
        guard let identity = currentPairingIdentity() else {
            _ = requirePairing(for: action)
            return nil
        }
        errorMessage = nil
        let turn = UUID()
        busy.insert(turn)
        defer { busy.remove(turn) }
        do {
            if let problem = try findProblem() {
                errorMessage = problem
                return nil
            }
            guard await requireCurrentHostAuthority(for: action, identity: identity) != nil else { return nil }
            let imported = try await get(identity)
            guard isCurrentPairingIdentity(identity) else { return nil }
            readings.files.change { files in
                files.removeAll { $0.id == imported.id }
                files.insert(imported, at: 0)
            }
            return imported
        } catch {
            guard isCurrentPairingIdentity(identity), !Task.isCancelled else { return nil }
            if !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) {
                errorMessage = error.localizedDescription
            }
            return nil
        }
    }
}
