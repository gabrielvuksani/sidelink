import Foundation

// MARK: - What the phone reads

/// How one read ended.
enum ReadEnd: Equatable {
    case arrived
    /// Something newer is here already, or is under way and can say more.
    case overtaken
    case failed(LoadFailure)
    /// Whoever asked has left, or the pairing is over.
    case dropped

    var problem: String? {
        guard case .failed(let failure) = self else { return nil }
        return failure.why
    }
}

extension HelperViewModel {
    func loadState(_ thing: LoadedThing) -> LoadState {
        if thing.needsPairing, !isPaired { return .failed("Pair with your computer first, in Settings.") }
        return readings.state(of: thing)
    }

    /// Reads one thing. Opening a screen does it too, so what goes wrong stands in its state and not in `errorMessage`.
    /// Without an identity the phone is not paired and looks for itself. `tellsOfComputer` is for what every full look
    /// begins with. The computer can say these at once, so no answer means that it does not answer.
    @discardableResult
    func read<Value>(
        _ what: WritableKeyPath<Readings, Load<Value>>,
        for identity: PairingIdentity?,
        tellsOfComputer: Bool = false,
        turn begun: UInt64? = nil,
        whatIsMissing: (Value) -> String? = { _ in nil },
        _ ask: () async throws -> Value
    ) async -> ReadEnd {
        guard isStill(identity) else { return .dropped }
        let turn = begun ?? readings[keyPath: what].begin()
        do {
            let answer = try await ask()
            guard isStill(identity) else { return .dropped }
            if tellsOfComputer { computerAnswered(turn) }
            return readings[keyPath: what].arrived(answer, problem: whatIsMissing(answer), turn: turn) ? .arrived : .overtaken
        } catch {
            if let identity, handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) { return .dropped }
            guard isStill(identity) else { return .dropped }
            if Task.isCancelled { return readings[keyPath: what].dropped(turn: turn).map(ReadEnd.failed) ?? .dropped }
            if tellsOfComputer { tellOfComputer(error, turn: turn) }
            // Without a pairing it was not the computer that was asked.
            let why = identity == nil ? error.localizedDescription : error.whyNotHere
            return readings[keyPath: what].failed(why, turn: turn).map(ReadEnd.failed) ?? .overtaken
        }
    }

    private func isStill(_ identity: PairingIdentity?) -> Bool {
        identity.map(isCurrentPairingIdentity) ?? (currentPairingIdentity() == nil)
    }

    // MARK: - The lists

    // To set one is a change the computer has confirmed. It makes no old answer new.

    var status: HelperStatusResponse? { readings.status.value }

    var config: HelperConfigDTO? {
        get { readings.config.value }
        set { readings.config.change { $0 = newValue } }
    }

    var accounts: [AccountDTO] {
        get { readings.accounts.value }
        set { readings.accounts.set(newValue) }
    }

    var devices: [DeviceDTO] {
        get { readings.devices.value }
        set { readings.devices.change { $0 = newValue } }
    }

    var ipas: [IpaArtifactDTO] {
        get { readings.files.value }
        set { readings.files.change { $0 = newValue } }
    }

    var installedApps: [InstalledAppDTO] {
        get { readings.apps.value }
        set { readings.apps.change { $0 = newValue } }
    }

    var unmanagedInstalledApps: [UnmanagedDeviceAppDTO] { readings.otherApps.value }

    var autoRefreshStates: [AutoRefreshStateDTO] {
        get { readings.renewals.value }
        set { readings.renewals.change { $0 = newValue } }
    }

    var sourceCatalogs: [SourceCatalog] {
        get { readings.sources.value.catalogs }
        set { readings.sources.change { $0.catalogs = newValue } }
    }

    var sourceCatalogFailures: [FailedSource] {
        get { readings.sources.value.failures }
        set { readings.sources.change { $0.failures = newValue } }
    }

    var trustedSources: [TrustedSourceDTO] { readings.trustedSources.value }

    var appIds: [HelperAppIdDTO] {
        get { readings.appIds.value.ids }
        set { readings.appIds.change { $0.ids = newValue } }
    }

    var appIdUsage: [HelperAppIdUsageDTO] {
        get { readings.appIds.value.usage }
        set { readings.appIds.change { $0.usage = newValue } }
    }

    var certificates: [HelperCertificateDTO] {
        get { readings.certificates.value }
        set { readings.certificates.change { $0 = newValue } }
    }

    var helperLogs: [HelperLogEntryDTO] {
        get { readings.logs.value }
        set { readings.logs.change { $0 = newValue } }
    }

    var activityLastSyncedAt: Date? {
        get { readings.activity.value }
        set { readings.activity.change { $0 = newValue } }
    }

    var isReadingActivity: Bool { readings.activity.isUnderWay }

    /// Why Activity is not up to date.
    var activityError: String? {
        readings.activity.state.problem.map { operationJobsById.isEmpty ? $0 : "\($0) This is what it knew last." }
    }

    // MARK: - Reading them

    func readAccounts(for identity: PairingIdentity) async -> ReadEnd {
        let end = await read(\.accounts, for: identity, tellsOfComputer: true) { try await api.listAccounts(baseURL: identity.baseURL, token: identity.token) }
        chooseWhatNobodyChose()
        return end
    }

    func readDevices(for identity: PairingIdentity) async -> ReadEnd {
        let end = await read(\.devices, for: identity) {
            do {
                return try await api.listDevices(baseURL: identity.baseURL, token: identity.token)
            } catch {
                // The status names devices too, but when it names none it does not say why.
                if case HelperAPIError.unauthorized = error { throw error }
                guard let named = status?.devices, !named.isEmpty else { throw error }
                return named
            }
        }
        chooseWhatNobodyChose()
        return end
    }

    func refreshSourceCatalogs() async {
        let identity = currentPairingIdentity()
        await read(\.sources, for: identity, whatIsMissing: \.problem) {
            if let identity { return try await sourcesOfComputer(identity) }
            return try await sourcesOfThisDevice()
        }
    }

    func refreshTrustedSources() async {
        let identity = currentPairingIdentity()
        await read(\.trustedSources, for: identity) {
            guard let identity else { return Self.bundledTrustedSources }
            return mergeTrustedSources(try await api.listTrustedSources(baseURL: identity.baseURL, token: identity.token))
        }
    }

    func refreshDeviceInventory(pairingIdentity identity: PairingIdentity) async {
        let device = selectedDeviceUdid
        guard !device.isEmpty else { return }
        await read(\.otherApps, for: identity) {
            try await api.listAllDeviceApps(baseURL: identity.baseURL, token: identity.token, deviceUdid: device).unmanaged
        }
    }

    /// What the computer sends of the log is only of the chosen level. Lines that come by themselves are of any.
    func showLogs(of level: String?) {
        guard level != logLevel else { return }
        logLevel = level
        readings.logs.startAgain()
    }

    func loadHelperLogs(level: String? = nil) async {
        showLogs(of: level)
        guard let identity = currentPairingIdentity() else { return }
        await read(\.logs, for: identity) { try await api.listLogs(baseURL: identity.baseURL, token: identity.token, level: level) }
    }

    func loadCertificates() async {
        guard let identity = currentPairingIdentity() else { return }
        await read(\.certificates, for: identity) { try await api.listCertificates(baseURL: identity.baseURL, token: identity.token) }
    }

    func loadAppIds() async {
        guard let identity = currentPairingIdentity() else { return }
        await readAppIds(for: identity)
    }

    @discardableResult
    func readAppIds(for identity: PairingIdentity) async -> ReadEnd {
        await read(\.appIds, for: identity) {
            async let ids = api.listAppIds(baseURL: identity.baseURL, token: identity.token)
            async let usage = api.getAppIdUsage(baseURL: identity.baseURL, token: identity.token)
            return try await Readings.AppIds(ids: ids.value, usage: usage)
        }
    }
}
