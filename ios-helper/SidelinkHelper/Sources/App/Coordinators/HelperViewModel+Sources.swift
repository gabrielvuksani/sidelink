import Foundation
import SwiftUI

// MARK: - Source Management

extension HelperViewModel {

    @discardableResult
    func addSourceFromDeepLink(_ urlString: String) async -> Bool {
        await addSource(urlString, whenDone: "Source added from the link")
    }

    /// A link can bring the next source while the one before is still being added, so each closes only its own question.
    func addAskedSource(_ asked: AskedSource) async {
        guard askedSource?.id == asked.id, askedSource?.isBeingAdded == false else { return }
        askedSource?.isBeingAdded = true
        await addSourceFromDeepLink(asked.url)
        if askedSource?.id == asked.id { askedSource = nil }
    }

    /// Adds what stands in the field, and empties it when nobody has written something else there meanwhile.
    @discardableResult
    func addCustomSource() async -> Bool {
        let sent = sourceURLInput
        guard await addSource(sent) else { return false }
        if sourceURLInput == sent { sourceURLInput = "" }
        return true
    }

    @discardableResult
    func addTrustedSource(_ source: TrustedSourceDTO) async -> Bool {
        await addSource(source.url)
    }

    private func addSource(_ address: String, whenDone done: String = "Source added") async -> Bool {
        errorMessage = nil
        func refuse(_ code: String, _ level: String, _ log: String, _ words: String) -> Bool {
            recordLocalActivity(level: level, code: "source.import.\(code)", message: log)
            errorMessage = words
            return false
        }

        let url = SidelinkSourceURLUtil.normalized(address)
        guard !url.isEmpty else { return refuse("empty", "warn", "No address of a source was entered.", "Enter the address of a source") }
        guard isValidRemoteURL(url) else { return refuse("invalid", "warn", "A source had an address that does not work.", "This is not a web address") }
        guard !hasSourceURL(url) else { return refuse("duplicate", "info", "This source was already added.", "You already have this source") }

        let identity = currentPairingIdentity()
        let generation = pairingIdentityGeneration
        func isStillHere() -> Bool { pairingIdentityGeneration == generation && currentPairingIdentity() == identity }
        if let identity, await requireCurrentHostAuthority(for: "add a source", identity: identity) == nil { return false }

        var isAdded = false
        await whileBusy {
            do {
                if let identity {
                    try await api.addSource(baseURL: identity.baseURL, token: identity.token, urlString: url)
                } else {
                    _ = try await api.fetchSourceManifest(urlString: url)
                }
                guard isStillHere() else { return }
                if identity == nil {
                    customSourceURLs.append(url)
                    persistCustomSources()
                }
                isAdded = true
                await refreshSourceCatalogs()
                guard isStillHere() else { return }
                recordLocalActivity(level: "info", code: "source.import.success", message: "Added the source \(url).")
                toastMessage = done
            } catch {
                guard isStillHere() else { return }
                if let identity, handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) { return }
                _ = refuse("failed", "error", "The source was not added: \(error.localizedDescription)", error.localizedDescription)
            }
        }
        return isAdded
    }

    /// Also one whose apps never loaded.
    func removeCustomSource(_ url: String) async {
        errorMessage = nil
        let normalized = SidelinkSourceURLUtil.normalized(url)
        if let paired = currentPairingIdentity() {
            let known = sourceCatalogs.map { ($0.sourceURL, $0.sourceId, $0.isBuiltIn) } + sourceCatalogFailures.map { ($0.url, $0.sourceId, $0.isBuiltIn) }
            guard case let (_, sourceId?, false)? = known.first(where: { SidelinkSourceURLUtil.normalized($0.0) == normalized }),
                  let identity = await requireCurrentHostAuthority(for: "remove a source", identity: paired)
            else { return }
            do {
                try await api.deleteSource(baseURL: identity.baseURL, token: identity.token, sourceId: sourceId)
            } catch {
                guard isCurrentPairingIdentity(identity) else { return }
                if !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) { errorMessage = error.localizedDescription }
                return
            }
            guard isCurrentPairingIdentity(identity) else { return }
        } else {
            guard !isOfficialSourceURL(url) else { return }
            customSourceURLs.removeAll { SidelinkSourceURLUtil.normalized($0) == normalized }
            persistCustomSources()
        }
        readings.sources.change { $0.remove(normalized) }
        await refreshSourceCatalogs()
    }

    /// With a pairing the computer has to read the source again. Its list alone would say the same as before.
    func tryAgain(_ source: FailedSource) async {
        errorMessage = nil
        if let sourceId = source.sourceId {
            guard let identity = await requireCurrentHostAuthority(for: "load a source") else { return }
            do {
                try await api.refreshSource(baseURL: identity.baseURL, token: identity.token, sourceId: sourceId)
            } catch {
                guard isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
                errorMessage = error.localizedDescription
            }
            guard isCurrentPairingIdentity(identity) else { return }
        }
        await refreshSourceCatalogs()
    }

    func canRemove(_ source: FailedSource) -> Bool {
        isPaired ? !source.isBuiltIn && source.sourceId != nil : !isOfficialSourceURL(source.url)
    }

    /// The computer has read them already.
    func sourcesOfComputer(_ identity: PairingIdentity) async throws -> Readings.Sources {
        let sources = try await api.listSources(baseURL: identity.baseURL, token: identity.token).filter(\.enabled)
        return Readings.Sources(
            catalogs: sources
                .compactMap { source in
                    source.cachedManifest.map {
                        SourceCatalog(sourceId: source.id, sourceURL: source.url, manifest: $0, isBuiltIn: source.isBuiltIn)
                    }
                }
                .sorted(by: Self.isBefore),
            failures: sources
                .filter { $0.cachedManifest == nil }
                .map { FailedSource(sourceId: $0.id, url: $0.url, name: $0.name, problem: "Your computer has not loaded its apps.", isBuiltIn: $0.isBuiltIn) }
        )
    }

    /// Without a pairing the phone reads the sources itself. One that does not load now keeps its apps from before.
    func sourcesOfThisDevice() async throws -> Readings.Sources {
        let feeds = ((config?.sourceFeeds.map(\.url) ?? []) + customSourceURLs + [Self.officialSourceURL]).map(SidelinkSourceURLUtil.normalized)
        var found = Readings.Sources()
        for url in Set(feeds).sorted() {
            do {
                let manifest = try await api.fetchSourceManifest(urlString: url)
                found.catalogs.append(SourceCatalog(sourceId: nil, sourceURL: url, manifest: manifest, isBuiltIn: isOfficialSourceURL(url)))
            } catch {
                try Task.checkCancellation()
                found.failures.append(FailedSource(sourceId: nil, url: url, name: nil, problem: error.localizedDescription, isBuiltIn: isOfficialSourceURL(url)))
                found.catalogs += sourceCatalogs.filter { $0.sourceURL == url }
            }
        }
        found.catalogs.sort(by: Self.isBefore)
        return found
    }

    private static func isBefore(_ one: SourceCatalog, _ other: SourceCatalog) -> Bool {
        one.manifest.name.localizedCaseInsensitiveCompare(other.manifest.name) == .orderedAscending
    }

    // MARK: - Source Helpers

    func loadCustomSourcesFromStorage() {
        guard let data = customSourceURLsJSON.data(using: .utf8),
              let decoded = try? JSONDecoder().decode([String].self, from: data)
        else {
            customSourceURLs = []
            return
        }
        customSourceURLs = Array(Set(decoded.map(SidelinkSourceURLUtil.normalized))).sorted()
    }

    func ensureDefaultSourcePresent() {
        if !customSourceURLs.contains(where: { SidelinkSourceURLUtil.normalized($0) == Self.officialSourceURL }) {
            customSourceURLs.append(Self.officialSourceURL)
            persistCustomSources()
        }
    }

    func persistCustomSources() {
        let unique = Array(Set(customSourceURLs.map(SidelinkSourceURLUtil.normalized))).sorted()
        customSourceURLs = unique
        let encoded = (try? JSONEncoder().encode(unique)).flatMap { String(data: $0, encoding: .utf8) } ?? "[]"
        customSourceURLsJSON = encoded
    }

    func hasSourceURL(_ url: String) -> Bool {
        let normalized = SidelinkSourceURLUtil.normalized(url)
        if isPaired {
            return (sourceCatalogs.map(\.sourceURL) + sourceCatalogFailures.map(\.url)).contains { SidelinkSourceURLUtil.normalized($0) == normalized }
        }
        return customSourceURLs.contains(where: { SidelinkSourceURLUtil.normalized($0) == normalized })
    }

    func mergeTrustedSources(_ remoteSources: [TrustedSourceDTO]) -> [TrustedSourceDTO] {
        var mergedByURL: [String: TrustedSourceDTO] = [:]
        for source in Self.bundledTrustedSources {
            mergedByURL[SidelinkSourceURLUtil.normalized(source.url).lowercased()] = source
        }

        for source in remoteSources {
            mergedByURL[SidelinkSourceURLUtil.normalized(source.url).lowercased()] = source
        }

        let remoteURLs = Set(remoteSources.map { SidelinkSourceURLUtil.normalized($0.url).lowercased() })
        return mergedByURL.values.sorted { lhs, rhs in
            let lhsRemote = remoteURLs.contains(SidelinkSourceURLUtil.normalized(lhs.url).lowercased())
            let rhsRemote = remoteURLs.contains(SidelinkSourceURLUtil.normalized(rhs.url).lowercased())
            if lhsRemote != rhsRemote {
                return lhsRemote && !rhsRemote
            }
            return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
        }
    }
}
