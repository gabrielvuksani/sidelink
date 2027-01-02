import Foundation
import SwiftUI

@MainActor
final class HelperViewModel: ObservableObject {
    static let officialSourceURL = SidelinkSourceURLUtil.canonicalOfficialSourceURL
    static let installPollingTimeout: TimeInterval = 20 * 60
    static let maxInstallLogEntries = 300
    static let maxOperationReceipts = 200
    static let bundledTrustedSources: [TrustedSourceDTO] = [
        TrustedSourceDTO(
            id: "altstore-classic",
            name: "AltStore Classic",
            url: "https://cdn.altstore.io/file/altstore/apps.json",
            iconURL: "https://altstore.io/images/icon.png",
            description: "The source of AltStore."
        ),
        TrustedSourceDTO(
            id: "cypwn",
            name: "CyPwn",
            url: "https://ipa.cypwn.xyz/cypwn_altstore.json",
            iconURL: nil,
            description: "The source of CyPwn."
        ),
        TrustedSourceDTO(
            id: "sidelink-official",
            name: "SideLink Official",
            url: officialSourceURL,
            iconURL: "https://raw.githubusercontent.com/gabrielvuksani/sidelink/main/build/icons/icon-1024.png",
            description: "The source that comes with SideLink."
        ),
    ]

    @AppStorage("backendURL") var backendURL = "" {
        didSet {
            if oldValue != backendURL {
                pairingDraftDidChange()
            }
        }
    }
    @AppStorage(PairingCredentialStorage.baseURLKey) var pairedBackendURL = ""
    @AppStorage("helperToken") private var legacyHelperToken = ""
    @Published private(set) var helperToken = ""
    @AppStorage("serverName") var serverName = ""
    @AppStorage("serverVersion") var serverVersion = ""
    @AppStorage("deviceId") var deviceId = ""
    /// The phone was paired with an older version. Today says so until it is paired again.
    @AppStorage("mustPairAgainAfterUpdate") private(set) var mustPairAgainAfterUpdate = false
    @AppStorage("customSourceURLs") var customSourceURLsJSON = "[]"
    @AppStorage("selectedAccountId") private var persistedSelectedAccountId = ""
    @AppStorage("primarySigningAccountId") private var persistedPrimarySigningAccountId = ""
    @AppStorage("selectedDeviceUdid") private var persistedSelectedDeviceUdid = ""

    @Published var pairingCode = "" {
        didSet {
            if oldValue != pairingCode {
                pairingDraftDidChange()
            }
        }
    }
    @Published var importURL = ""
    /// The import from a link that is under way. It can take minutes and belongs to the app, not to the sheet.
    @Published var linkImport: Task<Void, Never>?
    @Published var linkImportIsOpen = false {
        didSet { if !linkImportIsOpen { linkImportNews = nil } }
    }
    /// What the open sheet says about the link before, when another one is typed already.
    @Published var linkImportNews: String?
    /// Its page opens when the sheet has closed.
    @Published var fileFromLink: IpaArtifactDTO?
    @Published var selectedAccountId = "" {
        didSet { persistedSelectedAccountId = selectedAccountId }
    }
    @Published var primarySigningAccountId = "" {
        didSet { persistedPrimarySigningAccountId = primarySigningAccountId }
    }
    @Published var selectedDeviceUdid = "" {
        didSet {
            persistedSelectedDeviceUdid = selectedDeviceUdid
            guard oldValue != selectedDeviceUdid else { return }
            // Read from the other device.
            readings.otherApps.forget()
        }
    }
    @Published var sourceURLInput = ""
    @Published var askedSource: AskedSource?
    /// The question before an Apple Account goes.
    @Published var accountRemoval: AccountRemoval?
    @Published var activeInstall2FACode = ""

    @Published var readings = Readings()
    /// The level the log is read for. Nil is every level.
    var logLevel: String?
    /// A change of the computer's setting for automatic renewal that has no clear end yet.
    @Published var automaticRenewalChange: ActivityMutationDisposition?
    /// Why the computer refused the last change. It stands beside the switch until the next look or the next try.
    @Published var automaticRenewalRefusal: String?
    @Published var dailyOperations: DailyOperationsSnapshotDTO?
    @Published var dailyOperationsError: String?
    @Published var dailyOperationsLastSyncedAt: Date?
    @Published var dailyOperationsAuthorityExpired = true
    @Published var hostLastReachedAt: Date?
    @Published private(set) var contact = ComputerContact()
    @Published var operationJobsById: [String: InstallJobDetailDTO] = [:]
    @Published var activityAuthoritativeVersions: [String: InstallJobVersionFingerprint] = [:]
    @Published var activityMutationSuspensions: [String: ActivityMutationSuspension] = [:]
    @Published var activityReceiptValidationJobId: String?
    @Published var customSourceURLs: [String] = []
    /// Something is being done for a press. Each press has its own turn in `busy`.
    var isLoading: Bool {
        get { isWaiting || !busy.isEmpty }
        set { isWaiting = newValue }
    }
    @Published private var isWaiting = false
    /// A look at everything that somebody asked for is under way. It is no press, so it holds up no other.
    @Published private(set) var isLooking = false
    @Published var busy: Set<UUID> = []
    /// What was sent and has no answer yet, also from before the app was closed.
    @Published var unansweredOrders: [UnansweredOrder] = []
    /// What became of the ones that are answered now, until the person closes it.
    @Published var orderNews: [OrderNews] = []
    /// What went wrong after a press. It stays until the next press or until the person closes it, so
    /// nothing that loads may set it or take it away.
    @Published var errorMessage: String?
    /// Why the last refresh somebody asked for did not work. Only one that works takes it back.
    @Published private(set) var loadProblem: String?
    @Published var toastMessage: String?

    func closeProblem() {
        errorMessage = nil
        loadProblem = nil
    }

    @Published var discoveredBackends: [DiscoveredBackend] = []
    @Published var activeInstallJob: InstallJobDetailDTO?
    @Published var installConsolePresented = false
    @Published var installConsoleTitle = ""
    @Published var installConsoleSubtitle = ""
    @Published var pendingAppleAuth: PendingAppleAuthContext?
    @Published var localActivityLogs: [HelperLogEntryDTO] = []
    @Published var sseConnected = false
    @Published private(set) var isPairing = false

    private(set) var api: APIClient
    let authorityNow: () -> Date
    let authorityTTL: TimeInterval
    private let discovery = DiscoveryListener()
    let sseClient: any SSEStreaming
    var activeJobPollingTask: Task<Void, Never>?
    var activeJobPollingJobId: String?
    var activeJobPollingGeneration: UUID?
    private var sseReconnectTask: Task<Void, Never>?
    private var sseReconnectAttempt = 0
    private var activeSSEConnectionID: UUID?
    private var activeSSEPairingIdentity: PairingIdentity?
    private static let sseMaxRetries = 10
    private let sseReconnectSleep: @Sendable (TimeInterval) async -> Void
    private let loadStoredPairingIdentity: () -> PairingCredentialStorage.StoredIdentity?
    private let storePairingIdentity: (String, String) -> PairingCredentialStorage.StoredIdentity?
    private let revokeStoredPairingIdentity: (PairingCredentialStorage.StoredIdentity) -> Bool
    /// The last press on Install. Retry goes by it.
    var lastInstallOrder: InstallOrder?
    @Published var installBeingSent: UUID?
    var isSendingInstall: Bool { installBeingSent != nil }
    var installConsolePresentationJobId: String?
    var expectedInstallJobId: String?
    var hasPendingInstallPresentation = false
    var installConsoleAutoPresentationSuppressed = false
    var installConsoleAllowsNextDismissal = false
    var selectedOperationJobId: String?
    var selectedActivityReceiptJobId: String?
    var pendingAppleAuthIdentity: PairingIdentity?
    var storedPairingIdentityID = ""
    var pairingIdentityGeneration: UInt64 = 0
    private var pairingAttemptGeneration: UInt64 = 0
    private var pairingOnItsWay: (code: String, address: String, answer: Task<Bool, Never>)?
    private var refreshInFlightIdentity: PairingIdentity?
    private var refreshOwnershipGeneration: UInt64 = 0
    private var queuedRefreshIdentity: PairingIdentity?
    private var queuedRefreshShowsLoading = false
    /// The turn of the last question about Today, and of the one that was answered last.
    var dailyOperationsRefreshGeneration: UInt64 = 0
    var dailyOperationsAnswered: UInt64 = 0
    var dailyOperationSelectionGeneration: UInt64 = 0
    var dailyOperationsAuthorityGeneration: UInt64 = 0
    var dailyOperationsAuthorityExpiryTask: Task<Void, Never>?
    var activityAuthorityReadGenerationsByJob: [String: UInt64] = [:]

    init(
        api: APIClient = APIClient(),
        sseClient: any SSEStreaming = SSEClient(),
        authorityNow: @escaping () -> Date = Date.init,
        authorityTTL: TimeInterval = 5 * 60,
        sseReconnectSleep: @escaping @Sendable (TimeInterval) async -> Void = { delay in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
        },
        loadStoredPairingIdentity: @escaping () -> PairingCredentialStorage.StoredIdentity? = PairingCredentialStorage.loadIdentity,
        storePairingIdentity: @escaping (String, String) -> PairingCredentialStorage.StoredIdentity? = {
            PairingCredentialStorage.storeIdentity(baseURL: $0, token: $1)
        },
        revokeStoredPairingIdentity: @escaping (PairingCredentialStorage.StoredIdentity) -> Bool = PairingCredentialStorage.revokeIdentity,
        startLongLivedServices: Bool = true
    ) {
        self.api = api
        self.sseClient = sseClient
        self.authorityNow = authorityNow
        self.authorityTTL = authorityTTL
        self.sseReconnectSleep = sseReconnectSleep
        self.loadStoredPairingIdentity = loadStoredPairingIdentity
        self.storePairingIdentity = storePairingIdentity
        self.revokeStoredPairingIdentity = revokeStoredPairingIdentity

        if let storedIdentity = loadStoredPairingIdentity(),
           !PairingCredentialStorage.isRevoked(identityID: storedIdentity.id),
           !storedIdentity.token.isEmpty,
           let normalizedURL = normalizedBackendURL(storedIdentity.baseURL),
           normalizedURL == storedIdentity.baseURL
        {
            storedPairingIdentityID = storedIdentity.id
            pairedBackendURL = normalizedURL
            helperToken = storedIdentity.token
        } else {
            // An older version saved its pairing in another form, without the computer it belongs to.
            let hadOlderPairing = KeychainStore.get(PairingCredentialStorage.tokenKey)?.isEmpty == false || !legacyHelperToken.isEmpty
            if hadOlderPairing { mustPairAgainAfterUpdate = true }
            storedPairingIdentityID = ""
            pairedBackendURL = ""
            helperToken = ""
            serverName = ""
            serverVersion = ""
            deviceId = ""
            persistedPrimarySigningAccountId = ""
            persistedSelectedAccountId = ""
            persistedSelectedDeviceUdid = ""
        }
        _ = KeychainStore.remove(PairingCredentialStorage.tokenKey)
        legacyHelperToken = ""

        loadCustomSourcesFromStorage()
        ensureDefaultSourcePresent()
        primarySigningAccountId = persistedPrimarySigningAccountId
        selectedAccountId = persistedSelectedAccountId
        selectedDeviceUdid = persistedSelectedDeviceUdid
        readUnansweredOrders()
        self.api = api
            .sendingOnly { [weak self] address, token in await self?.isStillPaired(with: address, token: token) ?? false }
            .telling { [weak self] isTooOld, turn, address, token in await self?.hearAge(isTooOld, turn: turn, from: address, token: token) }

        discovery.onPayload = { [weak self] payload in
            Task { @MainActor in
                self?.ingestDiscovery(payload)
            }
        }

        sseClient.onEvent = { [weak self] connectionID, event, data in
            DispatchQueue.main.async {
                guard let self,
                      self.activeSSEConnectionID == connectionID,
                      let identity = self.activeSSEPairingIdentity,
                      self.isCurrentPairingIdentity(identity)
                else {
                    return
                }
                if self.isAuthorityRevocationEvent(event: event, data: data) {
                    self.losePairingAuthority(pairingIdentity: identity)
                    return
                }
                if event == "close" {
                    self.handleCurrentSSETransportClosure(
                        connectionID: connectionID,
                        pairingIdentity: identity
                    )
                    return
                }
                self.sseConnected = true
                self.sseReconnectAttempt = 0
                self.computerAnswered(ReadClock.tick())
                self.handleSSEEvent(event: event, data: data, pairingIdentity: identity)
            }
        }

        sseClient.onFailure = { [weak self] connectionID, error in
            DispatchQueue.main.async {
                guard let self,
                      self.activeSSEConnectionID == connectionID,
                      let identity = self.activeSSEPairingIdentity,
                      self.isCurrentPairingIdentity(identity)
                else {
                    return
                }
                self.handleCurrentSSETransportClosure(
                    connectionID: connectionID,
                    pairingIdentity: identity
                )
                // Something there does not take this phone. Whether that was SideLink only a question with an answer says.
                if case SSEStreamingError.refused = error { Task { _ = await self.readConfig(for: identity) } }
            }
        }

        if startLongLivedServices {
            discovery.start()
        }
    }

    deinit {
        // `deinit` runs off the main actor. Accessing @MainActor-isolated state
        // here is unsafe under Swift 6 strict concurrency. Only touch the
        // nonisolated subsystems; callers should invoke `invalidate()` from
        // the view's `.onDisappear` to deterministically release VM state.
        sseClient.disconnect()
        discovery.stop()
    }

    /// Call from the root view's lifecycle (e.g. `.onDisappear`) to cancel all
    /// in-flight tasks and tear down long-lived subscriptions before the
    /// ObservableObject is actually deallocated. This used to live in `deinit`
    /// but that required `@MainActor`-isolated state access from a nonisolated
    /// context, which produces Swift 6 strict-concurrency warnings.
    @MainActor
    func invalidate() {
        invalidateDailyOperationsAuthority(message: nil)
        invalidateDailyOperationSelection()
        activeJobPollingTask?.cancel()
        activeJobPollingTask = nil
        activeJobPollingJobId = nil
        activeJobPollingGeneration = nil
        sseReconnectTask?.cancel()
        sseReconnectTask = nil
        disconnectSSE()
        discovery.stop()
    }

    // MARK: - Computed Properties

    var isPaired: Bool {
        hasPairingCredential
    }

    var hasPairingCredential: Bool {
        currentPairingIdentity() != nil
    }

    /// Apple lets an iPhone hold only a few apps from free Apple IDs. This counts on the
    /// chosen phone, and only for a signing account known to be free.
    var freeAppsOnSelectedDevice: (used: Int, limit: Int)? {
        guard let limit = config?.freeAccountLimits?.maxActiveApps,
              primaryActiveSigningAccount?.accountType == "free",
              let device = selectedDevice
        else { return nil }
        let freeAccounts = Set(accounts.filter { $0.accountType == "free" }.map(\.id))
        let used = installedApps.filter { $0.isActive && $0.deviceUdid == device.id && freeAccounts.contains($0.accountId) }.count
        return loadState(.apps).knows(used) ? (used, limit) : nil
    }

    func isOnSelectedDevice(bundleId: String) -> Bool {
        installedApps.contains { $0.isActive && $0.deviceUdid == selectedDeviceUdid && $0.isApp(bundleId) }
    }

    /// Apple decides, so this never stops an install. An app that is there already takes no new place.
    func freeLimitWarning(bundleId: String) -> String? {
        guard let apps = freeAppsOnSelectedDevice, apps.used >= apps.limit, !isOnSelectedDevice(bundleId: bundleId) else { return nil }
        return "Apple may refuse this. With a free Apple Account a device can hold \(apps.limit) apps, and \(signingDeviceDisplayName) has \(apps.used) from SideLink."
    }

    /// How long before its end an app is due for renewal. The computer decides, and says two days unless changed there.
    var renewalWindow: TimeInterval {
        dailyOperations?.renewalWindow ?? 2 * 86_400
    }

    var installReadinessMessage: String? {
        if !isPaired {
            return "Pair with your computer to install and renew apps"
        }
        if computer == .tooOld { return Self.updateTheComputer }
        if activeAccounts.isEmpty {
            if pendingAppleAuth != nil { return "Enter the code from Apple in Settings first" }
            if !accounts.isEmpty { return "Sign in to your Apple Account again, in Settings" }
            return loadState(.accounts) == .loaded ? "Add an Apple Account in Settings first" : whyNotKnown(.accounts)
        }
        if primaryActiveSigningAccount == nil {
            return "Choose the Apple Account for new installs in Settings first"
        }
        if devices.isEmpty {
            return loadState(.devices) == .loaded ? "Connect a device to your computer first" : whyNotKnown(.devices)
        }
        if selectedDevice == nil {
            return selectedDeviceUdid.isEmpty
                ? "Choose the device for new installs in Settings first"
                : "Your computer does not see the device for new installs now. Connect it, or choose another one in Settings."
        }
        return nil
    }

    var installedAttentionCount: Int {
        let criticalExpirations = installedApps.filter {
            $0.isActive && ($0.mayNotOpen || $0.ends(within: 86_400))
        }.count

        let actionableJobIds: Set<String>
        if let dailyOperations {
            let actionIds = Set(dailyOperations.actions.map(\.id))
            let waitingJobIds = actionIds.contains("waiting-2fa")
                ? dailyOperations.operations.filter { $0.status == "waiting_2fa" }.map(\.jobId)
                : []
            let recentFailureJobIds = actionIds.contains("recent-failures")
                ? dailyOperations.recentOutcomes.filter { $0.status == "failed" }.map(\.jobId)
                : []
            actionableJobIds = Set(waitingJobIds + recentFailureJobIds)
        } else if let activeInstallJob,
                  isInstallJobInFlight(activeInstallJob) || activeInstallJob.status == "failed" {
            actionableJobIds = [activeInstallJob.id]
        } else {
            actionableJobIds = []
        }
        let installAttention = actionableJobIds.count
        return criticalExpirations + installAttention
    }

    var operationActivity: OperationActivityProjection {
        OperationActivityProjection.make(from: Array(operationJobsById.values))
    }

    var supportsExactJobCommandPreconditions: Bool {
        dailyOperations?.jobCommandPreconditionVersion == 1
    }

    func activityAuthorityState(for job: InstallJobDetailDTO) -> ActivityReceiptAuthorityState {
        if activityReceiptValidationJobId == job.id {
            return .checking
        }
        let fingerprint = InstallJobVersionFingerprint(job: job)
        if let suspension = activityMutationSuspensions[job.id],
           suspension.fingerprint == fingerprint {
            switch suspension.disposition {
            case .submitting: return .commandSubmitting
            case .accepted: return .commandAccepted
            case .outcomeUnknown: return .commandOutcomeUnknown
            }
        }
        // An open page can hold an older copy of the same version.
        let answeredAt = operationJobsById[job.id]?.answerNumber ?? job.answerNumber
        return activityAuthoritativeVersions[job.id] == fingerprint && isUpToDate(askedAt: answeredAt) ? .current : .lastKnown
    }

    var presentedActivityCommandDisabledReason: String? {
        jobCommandsUnavailableReason ?? presentedInstallJob.flatMap(whyNothingCanBeSent)
    }

    /// Why nothing can be sent for this task now, when the computer itself would take it.
    func whyNothingCanBeSent(for job: InstallJobDetailDTO) -> String? {
        let fingerprint = InstallJobVersionFingerprint(job: job)
        if let suspension = activityMutationSuspensions[job.id],
           suspension.fingerprint == fingerprint {
            switch suspension.disposition {
            case .submitting:
                return "SideLink is sending your last request. Wait until it is done."
            case .accepted:
                return "Your computer has your last request. SideLink waits for the result, so nothing is sent twice."
            case .outcomeUnknown:
                return "Your last request may have reached your computer. SideLink waits for a change, so nothing is sent twice."
            }
        }
        let isFromBefore = "This may be out of date. Refresh it before you do anything here."
        // One that is followed is asked for again and again, so this ends by itself.
        guard selectedActivityReceiptJobId == job.id else {
            return isUpToDate(askedAt: operationJobsById[job.id]?.answerNumber ?? job.answerNumber) ? nil : isFromBefore
        }

        switch activityAuthorityState(for: job) {
        case .current:
            return nil
        case .checking:
            return "SideLink is checking this task on your computer. The buttons work again when it answers."
        case .commandSubmitting:
            return "SideLink is sending your last request. Wait until it is done."
        case .commandAccepted:
            return "Your computer has your last request. You can do more here when this task changes."
        case .commandOutcomeUnknown:
            return "Your last request may have reached your computer. SideLink waits for a change, so nothing is sent twice."
        case .lastKnown:
            return isFromBefore
        }
    }

    /// What Retry Install would do now. The button and the press both go by it. Nil while nothing may be tried again,
    /// such as while the install waits for a code.
    var installRetry: InstallRetry? {
        guard let order = lastInstallOrder else { return nil }
        guard let job = presentedInstallJob else {
            guard order.jobId == nil else { return nil }
            return unansweredOrders.contains { $0.key == order.key } ? .sameOrder : .newOrder
        }
        return job.status == "failed" && job.id == order.jobId && selectedActivityReceiptJobId != job.id ? .newOrder : nil
    }

    /// Why nothing can be tried again here.
    var retryUnavailableReason: String? {
        let startAgain = "Start this again from the app itself, in Installed or Search."
        guard let job = presentedInstallJob else {
            guard let lastInstallOrder else { return startAgain }
            return lastInstallOrder.jobId == nil ? nil : "Your computer has this install. Activity says how it goes."
        }
        if job.operationKind == .repair, job.status == "failed" { return RenewalStop.review.instruction }
        if selectedActivityReceiptJobId == job.id { return startAgain }
        return job.status == "failed" && lastInstallOrder?.jobId != job.id ? startAgain : nil
    }

    var settingsAttentionCount: Int {
        if pendingAppleAuth != nil {
            return 1
        }
        return isPaired ? 0 : 1
    }

    var visibleLogs: [HelperLogEntryDTO] {
        let merged = helperLogs + localActivityLogs
        var seen = Set<String>()
        return merged
            .sorted { $0.at > $1.at }
            .filter { entry in
                seen.insert(entry.id).inserted
            }
    }

    var canStartInstall: Bool {
        installReadinessMessage == nil
    }

    var installConsoleResolvedTitle: String {
        if !installConsoleTitle.isEmpty {
            return installConsoleTitle
        }

        if let job = presentedInstallJob {
            return inferredInstallName(for: job)
        }

        return "Install"
    }

    var installConsoleResolvedSubtitle: String {
        if !installConsoleSubtitle.isEmpty {
            return installConsoleSubtitle
        }

        if let job = presentedInstallJob {
            return inferredInstallSubtitle(for: job)
        }

        return "You can follow the install here."
    }

    var activeInstallProgressFraction: Double {
        guard let job = presentedInstallJob, !job.steps.isEmpty else { return isLoading ? 0.08 : 0 }
        let finished = job.steps.filter { $0.status == "completed" || $0.status == "skipped" }.count
        return min(1, max(Double(finished) / Double(job.steps.count), job.status == "completed" ? 1 : 0.08))
    }

    var installConsoleRequiresPersistentPresentation: Bool {
        presentedInstallJob?.status == "waiting_2fa"
    }

    var presentedInstallJob: InstallJobDetailDTO? {
        guard !hasPendingInstallPresentation,
              let activeInstallJob,
              installConsolePresentationJobId == activeInstallJob.id
        else {
            return nil
        }
        return activeInstallJob
    }

    var presentedInstallLogs: [InstallJobLogDTO] {
        presentedInstallJob.map { readings[taskLog: $0.id].value } ?? []
    }

    var selectedAccount: AccountDTO? {
        accounts.first(where: { $0.id == selectedAccountId })
    }

    var primarySigningAccount: AccountDTO? {
        accounts.first(where: { $0.id == primarySigningAccountId })
    }

    var activeAccounts: [AccountDTO] {
        accounts.filter { $0.status == "active" }
    }

    var primaryActiveSigningAccount: AccountDTO? {
        activeAccounts.first(where: { $0.id == primarySigningAccountId })
    }

    var selectedDevice: DeviceDTO? {
        devices.first(where: { $0.id == selectedDeviceUdid })
    }

    /// One entry for each app, from the source with the newest version, as the computer does it. One that can be
    /// installed comes before one that has no file.
    var newestSourceApps: [NewestSourceApp] {
        var found: [NewestSourceApp] = []
        var places: [String: Int] = [:]
        for catalog in sourceCatalogs {
            for app in catalog.manifest.apps {
                let entry = NewestSourceApp(app: app, sourceName: catalog.manifest.name)
                if let place = places[app.bundleIdentifier] {
                    let known = found[place].app
                    let (hasFile, hadFile) = (!app.primaryDownloadURL.isEmpty, !known.primaryDownloadURL.isEmpty)
                    if hasFile != hadFile ? hasFile : AppVersion.isNewer(app.newestVersion, than: known.newestVersion) { found[place] = entry }
                } else {
                    places[app.bundleIdentifier] = found.count
                    found.append(entry)
                }
            }
        }
        return found
    }

    /// The name of any device with an app on it, also of one that is away.
    func deviceName(_ udid: String) -> String {
        devices.first { $0.id == udid }?.name ?? "a device your computer does not see now"
    }

    /// With more than one device each app has to say where it is.
    var hasSeveralDevices: Bool {
        Set(installedApps.map(\.deviceUdid) + devices.map(\.id)).count > 1
    }

    var signingDeviceDisplayName: String {
        selectedDevice?.name ?? "no device"
    }

    var primarySigningSummary: String? {
        guard let account = primaryActiveSigningAccount, let device = selectedDevice else { return nil }
        return "SideLink signs new installs with \(account.appleId) and puts them on \(device.name)."
    }

    func isOfficialSourceURL(_ url: String) -> Bool {
        SidelinkSourceURLUtil.normalized(url).caseInsensitiveCompare(Self.officialSourceURL) == .orderedSame
    }

    func canRemoveSource(_ catalog: SourceCatalog) -> Bool {
        if isPaired {
            return !catalog.isBuiltIn && catalog.sourceId != nil
        }
        return customSourceURLs.contains(catalog.sourceURL)
    }

    var accountsNeedingAttention: [AccountDTO] {
        accounts.filter { $0.status != "active" }
    }

    func accountNeedsAttention(_ account: AccountDTO) -> Bool {
        account.status != "active"
    }

    // MARK: - Primary Signing Identity

    func setPrimarySigningAccount(_ accountId: String, showConfirmation: Bool = true) {
        guard activeAccounts.contains(where: { $0.id == accountId }) else {
            errorMessage = "Sign in to this Apple Account first"
            return
        }

        primarySigningAccountId = accountId
        selectedAccountId = accountId
        errorMessage = nil

        if showConfirmation, let account = activeAccounts.first(where: { $0.id == accountId }) {
            toastMessage = "New installs use \(account.appleId) now"
        }
    }

    // MARK: - Pairing

    @discardableResult
    func pair() async -> Bool {
        let code = pairingCode.trimmingCharacters(in: .whitespacesAndNewlines)
        errorMessage = nil
        guard code.count == 6, code.allSatisfy(\.isNumber) else {
            errorMessage = "The pairing code has 6 digits."
            return false
        }

        guard let normalized = normalizedBackendURL(backendURL) else {
            errorMessage = "Enter the address of your computer, such as http://sidelink.local:4010."
            return false
        }

        // The code works once. Who asks for the same again gets the answer that is on its way.
        if isPairing, let pairingOnItsWay, pairingOnItsWay.code == code, pairingOnItsWay.address == normalized {
            return await pairingOnItsWay.answer.value
        }
        backendURL = normalized
        pairingAttemptGeneration &+= 1
        let attemptGeneration = pairingAttemptGeneration
        let answer = Task { await pair(with: code, at: normalized, attemptGeneration: attemptGeneration) }
        isPairing = true
        pairingOnItsWay = (code, normalized, answer)
        return await answer.value
    }

    private func pair(with code: String, at normalized: String, attemptGeneration: UInt64) async -> Bool {
        defer {
            if pairingAttemptGeneration == attemptGeneration {
                isPairing = false
            }
        }

        do {
            let result = try await api.pair(baseURL: normalized, code: code)
            guard pairingAttemptGeneration == attemptGeneration,
                  normalizedBackendURL(backendURL) == normalized,
                  !result.token.isEmpty
            else {
                return false
            }

            guard replacePairingIdentity(baseURL: normalized, token: result.token) else {
                errorMessage = "This device could not save the pairing. Try again."
                return false
            }
            guard let identity = currentPairingIdentity() else { return false }
            serverName = result.serverName ?? "SideLink"
            serverVersion = result.serverVersion ?? ""
            pairingCode = ""
            errorMessage = nil
            toastMessage = "Paired"
            computerAnswered(ReadClock.tick())
            Task { [weak self] in
                await self?.refreshAllSilently(pairingIdentity: identity)
            }
            return true
        } catch {
            guard pairingAttemptGeneration == attemptGeneration else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    func pairUsingPayload(_ rawPayload: String) async -> Bool {
        guard applyPairingPayload(rawPayload) else {
            return false
        }

        return await pair()
    }

    func applyPairingPayload(_ rawPayload: String) -> Bool {
        errorMessage = nil

        let trimmedPayload = rawPayload.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPayload.isEmpty else {
            errorMessage = "This QR code is empty."
            return false
        }

        guard let data = trimmedPayload.data(using: .utf8),
              let payload = try? JSONDecoder().decode(HelperPairingPayload.self, from: data)
        else {
            errorMessage = "This is not a pairing code of SideLink."
            return false
        }

        let normalizedCode = payload.code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard normalizedCode.count == 6, normalizedCode.allSatisfy(\.isNumber) else {
            errorMessage = "This QR code has no pairing code. Show a new one on your computer."
            return false
        }

        guard let normalizedURL = normalizedBackendURL(payload.backendUrl) else {
            errorMessage = "This QR code has no address that works. Show a new one on your computer."
            return false
        }

        pairingCode = normalizedCode
        backendURL = normalizedURL

        return true
    }

    private func normalizedBackendURL(_ raw: String) -> String? {
        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return nil }

        if !value.contains("://") {
            value = "http://\(value)"
        }

        guard let url = URL(string: value),
              let scheme = url.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              url.host != nil else {
            return nil
        }

        guard (url.path.isEmpty || url.path == "/"), url.query == nil, url.fragment == nil else {
            return nil
        }

        if scheme == "http", let host = url.host, !isLocalHost(host) {
            return nil
        }

        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        components.path = ""
        components.query = nil
        components.fragment = nil

        let normalized = components.string ?? value
        return normalized.hasSuffix("/") ? String(normalized.dropLast()) : normalized
    }

    // MARK: - Refresh

    func refreshAll(pairingIdentity: PairingIdentity? = nil) async {
        await refreshAll(showLoading: true, pairingIdentity: pairingIdentity)
    }

    func refreshAllSilently(pairingIdentity: PairingIdentity? = nil) async {
        await refreshAll(showLoading: false, pairingIdentity: pairingIdentity)
    }

    private func refreshAll(showLoading: Bool, pairingIdentity providedIdentity: PairingIdentity?) async {
        guard let initialIdentity = providedIdentity ?? currentPairingIdentity() else {
            await refreshSourceCatalogs()
            await refreshTrustedSources()
            return
        }
        guard isCurrentPairingIdentity(initialIdentity) else { return }

        if queueRefreshIfInFlight(identity: initialIdentity, showLoading: showLoading) {
            return
        }

        refreshOwnershipGeneration &+= 1
        let ownershipGeneration = refreshOwnershipGeneration
        refreshInFlightIdentity = initialIdentity
        await performFullRefreshPass(identity: initialIdentity, showLoading: showLoading)
        guard ownsRefreshCycle(identity: initialIdentity, generation: ownershipGeneration) else {
            return
        }

        // To wait for it is enough. What is asked for while it runs is the next one, and nobody here waits for that.
        await lookForWhoeverWaits(generation: ownershipGeneration)?.value
    }

    /// Whoever asked meanwhile is somebody else, so their look belongs to the app. It goes on without the page that began
    /// the first one, also when that page is left in the middle of it.
    @discardableResult
    private func lookForWhoeverWaits(generation: UInt64) -> Task<Void, Never>? {
        guard let look = takeQueuedRefresh() else {
            refreshInFlightIdentity = nil
            return nil
        }
        return Task { [weak self] in
            guard let self, self.ownsRefreshCycle(identity: look.identity, generation: generation) else { return }
            await self.performFullRefreshPass(identity: look.identity, showLoading: look.showsLoading)
            guard self.ownsRefreshCycle(identity: look.identity, generation: generation) else { return }
            self.lookForWhoeverWaits(generation: generation)
        }
    }

    private func performFullRefreshPass(identity: PairingIdentity, showLoading: Bool) async {
        isLooking = showLoading
        await performFullRefresh(identity: identity, wasAskedFor: showLoading)
        if isCurrentPairingIdentity(identity) { isLooking = false }
    }

    private func ownsRefreshCycle(identity: PairingIdentity, generation: UInt64) -> Bool {
        refreshInFlightIdentity == identity && refreshOwnershipGeneration == generation
    }

    private func queueRefreshIfInFlight(identity: PairingIdentity, showLoading: Bool) -> Bool {
        guard refreshInFlightIdentity != nil else { return false }
        queuedRefreshIdentity = identity
        queuedRefreshShowsLoading = queuedRefreshShowsLoading || showLoading
        return true
    }

    private func takeQueuedRefresh() -> (identity: PairingIdentity, showsLoading: Bool)? {
        defer {
            queuedRefreshIdentity = nil
            queuedRefreshShowsLoading = false
        }
        guard let identity = queuedRefreshIdentity,
              isCurrentPairingIdentity(identity)
        else {
            return nil
        }
        return (identity, queuedRefreshShowsLoading)
    }

    /// When nobody asked for it, a failure is not worth a message. The next one may work.
    private func performFullRefresh(identity: PairingIdentity, wasAskedFor: Bool) async {
        let start = ReadClock.tick()
        let requestedDeviceId = [selectedDeviceUdid, deviceId].first { !$0.isEmpty }
        async let statusEnd = read(\.status, for: identity, tellsOfComputer: true) {
            try await api.fetchStatus(baseURL: identity.baseURL, token: identity.token, deviceId: requestedDeviceId)
        }
        async let configEnd = readConfig(for: identity)
        async let accountsEnd = readAccounts(for: identity)
        async let filesEnd = read(\.files, for: identity, tellsOfComputer: true) { try await api.listIpas(baseURL: identity.baseURL, token: identity.token) }
        let ends = await [statusEnd, configEnd, accountsEnd, filesEnd]

        guard isCurrentPairingIdentity(identity) else { return }
        if case .failed(let failure)? = ends.first(where: { $0.problem != nil }) {
            // Somebody may have updated it, and the rest of this look, which would say so, does not come.
            if computer == .tooOld { await refreshDailyOperations(pairingIdentity: identity) }
            guard isCurrentPairingIdentity(identity) else { return }
            // When this look was left, it can be the failure of an earlier one that nobody has told yet.
            let since = min(start, failure.turn)
            readings.missed(failure.why, since: since)
            if let activeInstallJob { readings[taskLog: activeInstallJob.id].missed(failure.why, since: since) }
            todayIsFromBefore(because: failure.why, since: since)
            if wasAskedFor { loadProblem = failure.why }
            return
        }
        // Leaving the screen ends its load. That says nothing about the computer.
        guard !ends.contains(.dropped) else { return }

        var problems: [String] = []
        func note(_ end: ReadEnd, code: String, _ words: (String) -> String = { $0 }) {
            guard let problem = end.problem.map(words) else { return }
            problems.append(problem)
            recordLocalActivity(level: "warn", code: code, message: problem)
        }

        note(await readDevices(for: identity), code: "devices.refresh.partial")
        guard isCurrentPairingIdentity(identity) else { return }
        note(await read(\.apps, for: identity) {
            try await api.listInstalledApps(baseURL: identity.baseURL, token: identity.token, deviceUdid: nil)
        }, code: "installed.refresh.partial") { "Your apps could not be refreshed: \($0)" }
        guard isCurrentPairingIdentity(identity) else { return }
        await refreshDailyOperations(pairingIdentity: identity)
        guard isCurrentPairingIdentity(identity) else { return }
        await refreshLatestInstallJob(pairingIdentity: identity)
        guard isCurrentPairingIdentity(identity) else { return }
        await lookForUnansweredOrders(pairingIdentity: identity)
        guard isCurrentPairingIdentity(identity) else { return }
        await refreshSourceCatalogs()
        guard isCurrentPairingIdentity(identity) else { return }
        await refreshTrustedSources()
        guard isCurrentPairingIdentity(identity) else { return }
        await refreshDeviceInventory(pairingIdentity: identity)
        guard isCurrentPairingIdentity(identity) else { return }
        note(await readRenewals(for: identity), code: "scheduler.refresh.partial") { "SideLink could not check when apps are renewed: \($0)" }
        guard isCurrentPairingIdentity(identity) else { return }
        if let problem = await readAppIds(for: identity).problem { problems.append(problem) }
        guard isCurrentPairingIdentity(identity) else { return }
        connectSSEIfPossible(pairingIdentity: identity)
        // One that was left has not worked, and has not failed either.
        if !Task.isCancelled, problems.isEmpty || wasAskedFor { loadProblem = problems.first }
    }

    // MARK: - Whether the computer answers

    var computer: ComputerState { contact.state }

    /// SideLink there has answered what was asked with this turn. How old it is only `hearAge` says.
    func computerAnswered(_ turn: UInt64, isTooOld: Bool? = nil) {
        contact.hears(turn: turn, isTooOld: isTooOld)
        // A late answer does not change that it was silent since.
        if computer != .notReached { hostLastReachedAt = authorityNow() }
    }

    private func hearAge(_ isTooOld: Bool, turn: UInt64, from address: URL, token: String) {
        guard isStillPaired(with: address, token: token) else { return }
        computerAnswered(turn, isTooOld: isTooOld)
    }

    /// It did not. Somebody can change the setting for automatic renewal there until the phone hears about it again.
    func computerDidNotAnswer(_ turn: UInt64) {
        contact.hearsNothing(turn: turn)
        readings.config.missed("Your computer did not answer.", since: turn)
    }

    /// A no of SideLink is an answer. What something else there says is none.
    func tellOfComputer(_ error: Error, turn: UInt64) {
        if error.isAnswer { computerAnswered(turn) } else { computerDidNotAnswer(turn) }
    }

    // MARK: - Clear Pairing

    func clearLiveHostStateAfterPairingIdentityChange() {
        pairingAttemptGeneration &+= 1
        isPairing = false
        isLoading = false
        busy = []
        installBeingSent = nil
        closeProblem()
        toastMessage = nil
        refreshOwnershipGeneration &+= 1
        refreshInFlightIdentity = nil
        queuedRefreshIdentity = nil
        queuedRefreshShowsLoading = false
        activeJobPollingTask?.cancel()
        activeJobPollingTask = nil
        activeJobPollingJobId = nil
        activeJobPollingGeneration = nil
        sseReconnectTask?.cancel()
        sseReconnectTask = nil
        disconnectSSE()
        sseReconnectAttempt = 0

        isLooking = false
        endLinkImport()

        readings = Readings()
        contact = ComputerContact()
        hostLastReachedAt = nil
        automaticRenewalChange = nil
        automaticRenewalRefusal = nil
        operationJobsById = [:]
        activityAuthoritativeVersions = [:]
        activityMutationSuspensions = [:]
        activityReceiptValidationJobId = nil
        activityAuthorityReadGenerationsByJob = [:]
        activeInstallJob = nil
        expectedInstallJobId = nil
        selectedOperationJobId = nil
        selectedActivityReceiptJobId = nil
        hasPendingInstallPresentation = false
        installConsolePresentationJobId = nil
        installConsolePresented = false
        installConsoleTitle = ""
        installConsoleSubtitle = ""
        installConsoleAutoPresentationSuppressed = false
        installConsoleAllowsNextDismissal = false
        activeInstall2FACode = ""
        pendingAppleAuth = nil
        pendingAppleAuthIdentity = nil
        lastInstallOrder = nil
        accountRemoval = nil
        orderNews = []
        readUnansweredOrders()

        localActivityLogs = []

        primarySigningAccountId = ""
        selectedAccountId = ""
        selectedDeviceUdid = ""
        serverName = ""
        serverVersion = ""
        deviceId = ""
        invalidateDailyOperationsAuthority(
            message: dailyOperations == nil
                ? nil
                : (hasPairingCredential
                    ? "SideLink has to reach your computer first."
                    : "Pair again to update Today.")
        )
        invalidateDailyOperationSelection()
    }

    func clearPairing() {
        clearCommittedPairingIdentity()
        clearLiveHostStateAfterPairingIdentityChange()
        dailyOperations = nil
        dailyOperationsError = nil
        dailyOperationsLastSyncedAt = nil
    }

    // MARK: - App IDs

    /// The computer's saved list comes after it, also when Apple did not answer. Apple is only asked by a press.
    func checkAppIdsWithApple() async {
        errorMessage = nil
        guard let identity = await requireCurrentHostAuthority(for: "check your App IDs with Apple") else { return }
        do {
            let answer = try await api.listAppIds(baseURL: identity.baseURL, token: identity.token, sync: true)
            guard isCurrentPairingIdentity(identity) else { return }
            readings.appIds.change { $0.ids = answer.value }
            errorMessage = answer.problem
        } catch {
            guard isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
            errorMessage = error.localizedDescription
        }
        await readAppIds(for: identity)
    }

    func deleteAppId(_ appId: String) async {
        guard let identity = await requireCurrentHostAuthority(for: "delete an App ID") else { return }

        errorMessage = nil
        do {
            try await api.deleteAppId(
                baseURL: identity.baseURL,
                token: identity.token,
                appId: appId
            )
            guard isCurrentPairingIdentity(identity) else { return }
            readings.appIds.change { $0.ids.removeAll { $0.id == appId } }
            toastMessage = "App ID deleted"
            await readAppIds(for: identity)
        } catch {
            guard isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
            if case HelperAPIError.notSent = error { return }
            var isAnswered = false
            if case HelperAPIError.commandRejected = error { isAnswered = true }
            errorMessage = isAnswered
                ? error.localizedDescription
                : "Your computer did not say whether this App ID is deleted. This is its list now. SideLink asks Apple again only when you do."
            // The saved list costs Apple nothing.
            if await readAppIds(for: identity) == .arrived, !isAnswered, !appIds.contains(where: { $0.id == appId }) {
                errorMessage = nil
                toastMessage = "App ID deleted"
            }
        }
    }

    // MARK: - Discovery

    func applyDiscoveredBackend(_ backend: DiscoveredBackend) {
        backendURL = backend.url
        errorMessage = nil
    }

    // MARK: - Internal Helpers

    func requirePairing(for action: String) -> Bool {
        guard isPaired else {
            errorMessage = Self.pairFirst(for: action)
            return false
        }
        return true
    }

    private static func pairFirst(for action: String) -> String { "Pair with your computer before you \(action)." }

    func requireInstallReadiness() -> Bool {
        guard let message = installReadinessMessage else {
            return true
        }

        errorMessage = message
        return false
    }

    func recordLocalActivity(level: String, code: String, message: String) {
        let entry = HelperLogEntryDTO(
            id: "local-\(UUID().uuidString)",
            level: level,
            code: code,
            message: message,
            at: ISO8601DateFormatter().string(from: Date())
        )
        localActivityLogs.insert(entry, at: 0)
        if localActivityLogs.count > 100 {
            localActivityLogs.removeLast(localActivityLogs.count - 100)
        }
    }

    func isValidRemoteURL(_ raw: String) -> Bool {
        guard let url = URL(string: raw), let scheme = url.scheme?.lowercased(), let host = url.host else {
            return false
        }
        guard scheme == "https" || scheme == "http" else {
            return false
        }
        return scheme == "https" || isLocalHost(host)
    }

    /// A choice stays as it is, also while the computer does not see the device or the account. Nothing takes its place by itself.
    func chooseWhatNobodyChose() {
        if primarySigningAccountId.isEmpty { primarySigningAccountId = automaticPrimarySigningAccount()?.id ?? "" }
        selectedAccountId = primarySigningAccountId
        if selectedDeviceUdid.isEmpty { selectedDeviceUdid = devices.first?.id ?? "" }
    }

    private func automaticPrimarySigningAccount() -> AccountDTO? {
        activeAccounts.min { lhs, rhs in
            let lhsDate = accountCreatedDate(lhs)
            let rhsDate = accountCreatedDate(rhs)

            switch (lhsDate, rhsDate) {
            case let (lhsDate?, rhsDate?):
                if lhsDate != rhsDate {
                    return lhsDate < rhsDate
                }
            case (_?, nil):
                return true
            case (nil, _?):
                return false
            default:
                break
            }

            return lhs.appleId.localizedCaseInsensitiveCompare(rhs.appleId) == .orderedAscending
        }
    }

    private func accountCreatedDate(_ account: AccountDTO) -> Date? {
        guard let createdAt = account.createdAt, !createdAt.isEmpty else { return nil }
        return ISO8601DateFormatter().date(from: createdAt)
    }

    // MARK: - SSE

    func connectSSEIfPossible(pairingIdentity: PairingIdentity? = nil) {
        guard let identity = pairingIdentity ?? currentPairingIdentity(),
              isCurrentPairingIdentity(identity),
              let url = URL(string: identity.baseURL + "/api/helper/events")
        else {
            return
        }
        if activeSSEConnectionID != nil, activeSSEPairingIdentity == identity {
            return
        }
        sseReconnectTask?.cancel()
        let connectionID = sseClient.connect(
            url: url,
            headers: ["x-sidelink-helper-token": identity.token]
        )
        activeSSEConnectionID = connectionID
        activeSSEPairingIdentity = identity
    }

    private func scheduleSSEReconnect(pairingIdentity identity: PairingIdentity) {
        guard isCurrentPairingIdentity(identity) else { return }
        sseReconnectTask?.cancel()

        guard sseReconnectAttempt < Self.sseMaxRetries else {
            loadProblem = "SideLink lost the connection to your computer and tried \(Self.sseMaxRetries) times. Pull down to try again."
            return
        }

        let attempt = min(sseReconnectAttempt, 5)
        let delaySeconds = pow(2.0, Double(attempt))
        sseReconnectAttempt += 1
        sseReconnectTask = Task { [weak self] in
            guard let self else { return }
            await self.sseReconnectSleep(min(delaySeconds, 30))
            guard !Task.isCancelled else { return }
            guard self.isCurrentPairingIdentity(identity) else { return }
            self.connectSSEIfPossible(pairingIdentity: identity)
        }
    }

    private func handleCurrentSSETransportClosure(
        connectionID: UUID,
        pairingIdentity identity: PairingIdentity
    ) {
        guard activeSSEConnectionID == connectionID,
              activeSSEPairingIdentity == identity,
              isCurrentPairingIdentity(identity)
        else {
            return
        }
        activeSSEConnectionID = nil
        activeSSEPairingIdentity = nil
        sseConnected = false
        // This one has no question before it, so it counts from now.
        computerDidNotAnswer(ReadClock.tick())
        sseClient.disconnect()
        scheduleSSEReconnect(pairingIdentity: identity)
    }

    private func disconnectSSE() {
        activeSSEConnectionID = nil
        activeSSEPairingIdentity = nil
        sseConnected = false
        sseClient.disconnect()
    }

    private func pairingDraftDidChange() {
        pairingAttemptGeneration &+= 1
        isPairing = false
    }

    @discardableResult
    func replacePairingIdentity(baseURL: String, token: String) -> Bool {
        let normalizedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedBaseURL = normalizedToken.isEmpty ? "" : (normalizedBackendURL(baseURL) ?? "")
        guard normalizedToken.isEmpty || !normalizedBaseURL.isEmpty else { return false }

        if normalizedToken.isEmpty {
            return clearCommittedPairingIdentity()
        }

        let storedIdentity: PairingCredentialStorage.StoredIdentity
        let liveIdentityMatches = pairedBackendURL == normalizedBaseURL
            && helperToken == normalizedToken
            && !storedPairingIdentityID.isEmpty
        if liveIdentityMatches,
           let persistedIdentity = loadStoredPairingIdentity(),
           persistedIdentity.id == storedPairingIdentityID,
           persistedIdentity.baseURL == normalizedBaseURL,
           persistedIdentity.token == normalizedToken,
           !PairingCredentialStorage.isRevoked(identityID: persistedIdentity.id)
        {
            storedIdentity = persistedIdentity
        } else {
            guard let writtenIdentity = storePairingIdentity(normalizedBaseURL, normalizedToken),
                  !PairingCredentialStorage.isRevoked(identityID: writtenIdentity.id),
                  let persistedIdentity = loadStoredPairingIdentity(),
                  persistedIdentity == writtenIdentity,
                  persistedIdentity.baseURL == normalizedBaseURL,
                  persistedIdentity.token == normalizedToken
            else {
                return false
            }
            storedIdentity = persistedIdentity
        }

        let changed = storedPairingIdentityID != storedIdentity.id
            || pairedBackendURL != storedIdentity.baseURL
            || helperToken != storedIdentity.token
        storedPairingIdentityID = storedIdentity.id
        pairedBackendURL = storedIdentity.baseURL
        helperToken = storedIdentity.token
        mustPairAgainAfterUpdate = false
        _ = KeychainStore.remove(PairingCredentialStorage.tokenKey)
        legacyHelperToken = ""
        if changed {
            pairingIdentityDidChange()
            dailyOperations = nil
            dailyOperationsError = nil
            dailyOperationsLastSyncedAt = nil
        }
        return true
    }

    @discardableResult
    func clearCommittedPairingIdentity() -> Bool {
        guard let storedIdentity = liveStoredPairingIdentity() else {
            forceClearLivePairingIdentityAfterStorageFailure()
            return true
        }

        PairingCredentialStorage.markRevoked(identityID: storedIdentity.id)
        let storageCleared = revokeStoredPairingIdentity(storedIdentity)
        forceClearLivePairingIdentityAfterStorageFailure()
        return storageCleared
    }

    @discardableResult
    func revokeCommittedPairingIdentity(pairingIdentity identity: PairingIdentity) -> Bool {
        guard storedPairingIdentityID == identity.id,
              pairedBackendURL == identity.baseURL,
              helperToken == identity.token
        else { return true }

        let storedIdentity = PairingCredentialStorage.StoredIdentity(
            id: identity.id,
            baseURL: identity.baseURL,
            token: identity.token
        )
        PairingCredentialStorage.markRevoked(identityID: identity.id)
        let storageCleared = revokeStoredPairingIdentity(storedIdentity)
        forceClearLivePairingIdentityAfterStorageFailure()
        return storageCleared
    }

    @discardableResult
    func reconcilePairingAuthority(
        message: String = "Your computer does not know this device any more. Pair again."
    ) -> Bool {
        guard let liveIdentity = liveStoredPairingIdentity() else { return false }
        let persistedIdentity = loadStoredPairingIdentity()
        guard !PairingCredentialStorage.isRevoked(identityID: liveIdentity.id),
              persistedIdentity == liveIdentity
        else {
            PairingCredentialStorage.markRevoked(identityID: liveIdentity.id)
            _ = revokeStoredPairingIdentity(liveIdentity)
            forceClearLivePairingIdentityAfterStorageFailure()
            expireDailyOperationsAuthority(message: "Pair again to update Today.")
            errorMessage = message
            return true
        }
        return false
    }

    private func liveStoredPairingIdentity() -> PairingCredentialStorage.StoredIdentity? {
        guard !storedPairingIdentityID.isEmpty,
              !pairedBackendURL.isEmpty,
              !helperToken.isEmpty
        else { return nil }
        return PairingCredentialStorage.StoredIdentity(
            id: storedPairingIdentityID,
            baseURL: pairedBackendURL,
            token: helperToken
        )
    }

    func forceClearLivePairingIdentityAfterStorageFailure() {
        let changed = !storedPairingIdentityID.isEmpty || !pairedBackendURL.isEmpty || !helperToken.isEmpty
        storedPairingIdentityID = ""
        pairedBackendURL = ""
        helperToken = ""
        legacyHelperToken = ""
        if changed {
            pairingIdentityDidChange()
        }
    }

    private func isLocalHost(_ host: String) -> Bool {
        SidelinkNetworkUtil.isLocalHost(host)
    }

    // MARK: - SSE Event Handling

    func handleSSEEvent(event: String, data: String, pairingIdentity identity: PairingIdentity) {
        guard isCurrentPairingIdentity(identity), !data.isEmpty else {
            return
        }

        if isAuthorityRevocationEvent(event: event, data: data) {
            losePairingAuthority(pairingIdentity: identity)
            return
        }

        if event == "job-update" {
            let payload = parseJSONDictionary(data)
            if let jobId = payload?["jobId"] as? String ?? payload?["id"] as? String {
                let authorityRead = beginActivityDetailAuthorityRead(
                    jobId: jobId,
                    purpose: .invalidation
                )
                Task {
                    do {
                        let job = try await api.getInstallJob(
                            baseURL: identity.baseURL,
                            token: identity.token,
                            jobId: jobId
                        )
                        guard isCurrentPairingIdentity(identity) else { return }
                        guard let renderedJob = publishActivityDetailAuthority(
                            job,
                            readToken: authorityRead
                        ) else { return }
                        let ownsConsole = if let selectedJobId = selectedOperationJobId {
                            selectedJobId == jobId
                        } else {
                            expectedInstallJobId == jobId
                                || installConsolePresentationJobId == jobId
                                || activeInstallJob?.id == jobId
                        }
                        if ownsConsole {
                            let snapshot = applyInstallSnapshot(renderedJob, pairingIdentity: identity)
                            if installConsoleTitle.isEmpty {
                                installConsoleTitle = inferredInstallName(for: snapshot)
                            }
                            if installConsoleSubtitle.isEmpty {
                                installConsoleSubtitle = inferredInstallSubtitle(for: snapshot)
                            }
                            if isInstallJobInFlight(snapshot) && !installConsoleAutoPresentationSuppressed {
                                installConsolePresented = true
                            }
                        }
                        await refreshDailyOperations(pairingIdentity: identity)
                    } catch HelperAPIError.notFound(_) {
                        guard isCurrentPairingIdentity(identity) else { return }
                        _ = invalidateActivityDetailAuthority(
                            jobId: jobId,
                            readToken: authorityRead
                        )
                    } catch {
                        guard isCurrentPairingIdentity(identity) else { return }
                        if !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) {
                            finishActivityDetailAuthorityReadFailure(
                                jobId: jobId,
                                readToken: authorityRead
                            )
                        }
                    }
                }
                return
            }

            activityAuthoritativeVersions = [:]
            Task {
                await refreshDailyOperations(pairingIdentity: identity)
                guard isCurrentPairingIdentity(identity) else { return }
                await refreshLatestInstallJob(pairingIdentity: identity)
            }
            return
        }

        if event == "job-log" {
            guard let payload = parseJSONDictionary(data),
                  let jobId = payload["jobId"] as? String,
                  activeInstallJob?.id == jobId,
                  let logData = data.data(using: .utf8)
            else {
                return
            }
            guard let entry: InstallJobLogDTO = try? JSONDecoder().decode(InstallJobLogDTO.self, from: logData) else {
                return
            }

            readings[taskLog: jobId].change {
                $0 = InstallJobLogOrdering.merge(persisted: $0, live: [entry], jobId: jobId, limit: Self.maxInstallLogEntries)
            }
            if let activeInstallJob {
                self.activeInstallJob = reconcileInstallJob(activeInstallJob, logs: readings[taskLog: jobId].value)
            }
            return
        }

        if event == "log" {
            guard let logData = data.data(using: .utf8),
                  let entry = try? JSONDecoder().decode(HelperLogEntryDTO.self, from: logData)
            else {
                return
            }

            readings.logs.change { lines in
                lines.removeAll { $0.id == entry.id }
                lines = [entry] + lines.prefix(199)
            }
            return
        }

        if event == "device-update" || event == "account-update" {
            refreshAllAfterSSEInvalidation(pairingIdentity: identity)
            return
        }

        if event == "scheduler-update" || event == "app-update" {
            refreshAllAfterSSEInvalidation(pairingIdentity: identity)
        }
    }

    private func refreshAllAfterSSEInvalidation(pairingIdentity identity: PairingIdentity) {
        guard isCurrentPairingIdentity(identity) else { return }
        if queueRefreshIfInFlight(identity: identity, showLoading: false) {
            return
        }
        Task { [weak self] in
            await self?.refreshAllSilently(pairingIdentity: identity)
        }
    }

    private func parseJSONDictionary(_ raw: String) -> [String: Any]? {
        guard let data = raw.data(using: .utf8),
              let value = try? JSONSerialization.jsonObject(with: data),
              let dict = value as? [String: Any]
        else {
            return nil
        }
        return dict
    }

    private func isAuthorityRevocationEvent(event: String, data: String) -> Bool {
        event == "authority-revoked"
            && parseJSONDictionary(data)?["reason"] as? String == "token_rotated"
    }

    // MARK: - Discovery (Network)

    private func ingestDiscovery(_ payload: DiscoveryBroadcastDTO) {
        guard let address = preferredDiscoveryAddress(from: payload.addresses) else {
            return
        }

        let host = address.contains(":") ? "[\(address)]" : address
        let url = "http://\(host):\(payload.port)"
        let now = Date()

        if let idx = discoveredBackends.firstIndex(where: { $0.url == url }) {
            discoveredBackends[idx].name = payload.name
            discoveredBackends[idx].lastSeenAt = now
        } else {
            discoveredBackends.append(
                DiscoveredBackend(
                    id: url,
                    name: payload.name,
                    url: url,
                    lastSeenAt: now
                )
            )
        }

        discoveredBackends = discoveredBackends
            .filter { now.timeIntervalSince($0.lastSeenAt) < 20 }
            .sorted { $0.lastSeenAt > $1.lastSeenAt }

        if !isPaired && backendURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            backendURL = url
        }
    }

    private func preferredDiscoveryAddress(from addresses: [String]) -> String? {
        let cleaned = addresses
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }

        if let preferred = cleaned.first(where: { isPreferredDiscoveryHost($0) }) {
            return preferred
        }

        return cleaned.first(where: { !$0.hasPrefix("127.") && !$0.hasPrefix("169.254.") && $0 != "::1" })
    }

    private func isPreferredDiscoveryHost(_ host: String) -> Bool {
        let lower = host.lowercased()
        if lower.hasSuffix(".local") {
            return true
        }
        return isLocalHost(lower) && !lower.hasPrefix("127.") && !lower.hasPrefix("169.254.")
    }
}
