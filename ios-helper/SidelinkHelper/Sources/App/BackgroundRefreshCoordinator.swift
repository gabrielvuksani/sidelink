import Foundation

struct BackgroundRefreshAttemptSummary: Codable {
    let pairingIdentityID: String
    let attemptedAt: String
    let candidates: Int
    let requested: Int
    /// The computer said no.
    let failed: Int
    let cancelled: Bool
    /// Nobody knows whether these arrived. An older version of this app did not save it, and counted them as failed.
    var unconfirmed: Int?
    /// The computer did not even say which apps are due.
    var couldNotAsk: Bool?
    /// The computer took these before, and they have failed there.
    var ended: Int?
    /// It is too old to be asked when nobody presses anything.
    var isTooOld: Bool?

    var words: String {
        if isTooOld == true { return "Nothing was asked for. Update SideLink on your computer first." }
        if couldNotAsk == true {
            return cancelled
                ? "iOS stopped it before your computer said which apps are due."
                : "Your computer did not say which apps are due."
        }
        let unconfirmed = unconfirmed ?? 0
        return [
            "Asked your computer to renew \(requested) of \(candidates) apps.",
            failed > 0 ? "It refused \(failed)." : nil,
            unconfirmed > 0 ? "It did not answer for \(unconfirmed)." : nil,
            ended.map { $0 == 1 ? "1 renewal failed there." : "\($0) renewals failed there." },
            cancelled ? "iOS stopped it early." : nil,
        ].compactMap { $0 }.joined(separator: " ")
    }
}

#if os(iOS)
import BackgroundTasks
import UserNotifications

protocol BackgroundRefreshNotificationCenter: AnyObject {
    func requestAuthorizationIfNeeded() async
    func add(_ request: UNNotificationRequest) async throws
    func removePendingNotificationRequests(withIdentifiers identifiers: [String]) async
    func removeDeliveredNotifications(withIdentifiers identifiers: [String]) async
}

private final class SystemBackgroundRefreshNotificationCenter: BackgroundRefreshNotificationCenter {
    private let center = UNUserNotificationCenter.current()

    func requestAuthorizationIfNeeded() async {
        let settings = await center.notificationSettings()
        if settings.authorizationStatus == .notDetermined {
            _ = try? await center.requestAuthorization(options: [.alert, .sound])
        }
    }

    func add(_ request: UNNotificationRequest) async throws {
        try await center.add(request)
    }

    func removePendingNotificationRequests(withIdentifiers identifiers: [String]) async {
        center.removePendingNotificationRequests(withIdentifiers: identifiers)
    }

    func removeDeliveredNotifications(withIdentifiers identifiers: [String]) async {
        center.removeDeliveredNotifications(withIdentifiers: identifiers)
    }
}

final class BackgroundRefreshCoordinator {
    static let shared = BackgroundRefreshCoordinator()

    private let appRefreshTaskID = "com.sidelink.ioshelper.refresh"
    private let processingTaskID = "com.sidelink.ioshelper.refresh.processing"
    private let attemptSummaryKey = "backgroundRefreshLastAttemptSummary"
    static let toldToUpdateKey = "toldToUpdateComputer"
    private let api: APIClient
    private let notificationCenter: any BackgroundRefreshNotificationCenter
    private let loadStoredPairingIdentity: () -> PairingCredentialStorage.StoredIdentity?
    private let revokeStoredPairingIdentity: (PairingCredentialStorage.StoredIdentity) -> Bool

    init(
        api: APIClient = APIClient(),
        notificationCenter: any BackgroundRefreshNotificationCenter = SystemBackgroundRefreshNotificationCenter(),
        loadStoredPairingIdentity: @escaping () -> PairingCredentialStorage.StoredIdentity? = PairingCredentialStorage.loadIdentity,
        revokeStoredPairingIdentity: @escaping (PairingCredentialStorage.StoredIdentity) -> Bool = PairingCredentialStorage.revokeIdentity
    ) {
        self.api = api.sendingOnly { address, token in
            guard let now = loadStoredPairingIdentity(), !PairingCredentialStorage.isRevoked(identityID: now.id) else { return false }
            return now.token == token && address.absoluteString.hasPrefix(now.baseURL + "/")
        }
        self.notificationCenter = notificationCenter
        self.loadStoredPairingIdentity = loadStoredPairingIdentity
        self.revokeStoredPairingIdentity = revokeStoredPairingIdentity
    }

    func registerTasks() {
        // This phone once had a switch of its own. The computer's setting counts for both now.
        UserDefaults.standard.removeObject(forKey: "backgroundRefreshEnabled")

        BGTaskScheduler.shared.register(forTaskWithIdentifier: appRefreshTaskID, using: nil) { task in
            guard let refreshTask = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            self.handleAppRefresh(task: refreshTask)
        }

        BGTaskScheduler.shared.register(forTaskWithIdentifier: processingTaskID, using: nil) { task in
            // Keep a no-op processing task registered so the identifier remains valid.
            task.setTaskCompleted(success: true)
        }
    }

    func requestNotificationAuthorizationIfNeeded() async {
        await notificationCenter.requestAuthorizationIfNeeded()
    }

    func latestAttemptSummary() -> BackgroundRefreshAttemptSummary? {
        guard let data = UserDefaults.standard.data(forKey: attemptSummaryKey) else {
            return nil
        }
        guard let summary = try? JSONDecoder().decode(BackgroundRefreshAttemptSummary.self, from: data),
              summary.pairingIdentityID == currentPairingIdentity()?.id
        else {
            return nil
        }
        return summary
    }

    /// Also while automatic renewal is off: only the computer can say that it is on again.
    func scheduleAppRefresh() {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: appRefreshTaskID)

        let intervalMinutes = UserDefaults.standard.object(forKey: "backgroundRefreshIntervalMinutes") as? Int ?? 30
        let request = BGAppRefreshTaskRequest(identifier: appRefreshTaskID)
        request.earliestBeginDate = Date(timeIntervalSinceNow: TimeInterval(max(15, intervalMinutes) * 60))

        do {
            try BGTaskScheduler.shared.submit(request)
        } catch {
            // iOS may reject duplicate/pending requests; this is expected.
        }
    }

    private func handleAppRefresh(task: BGAppRefreshTask) {
        scheduleAppRefresh()

        let refreshTask = Task {
            let success = await performRefreshCycle()
            task.setTaskCompleted(success: success)
        }

        task.expirationHandler = {
            refreshTask.cancel()
        }
    }

    func performRefreshCycle() async -> Bool {
        guard let identity = currentPairingIdentity() else {
            clearAttemptSummary()
            return false
        }

        let states: [AutoRefreshStateDTO]
        do {
            states = try await api.listAutoRefreshStates(baseURL: identity.baseURL, token: identity.token)
            guard isCurrentPairingIdentity(identity) else { return false }
        } catch {
            if isUnauthorized(error) {
                await revokePairingAuthority(identity)
                return false
            }
            guard isCurrentPairingIdentity(identity) else { return false }
            // Nothing was going to be renewed, so there is nothing to report.
            guard LastKnownAutomaticRenewal.load(pairingIdentityID: identity.id) != false else { return false }
            persistAttemptSummary(pairingIdentity: identity, cancelled: Task.isCancelled, couldNotAsk: true)
            if !Task.isCancelled {
                await postRefreshFailureNotification("SideLink could not reach your computer to ask which apps are due. Open SideLink and try again.", pairingIdentity: identity)
            }
            return false
        }

        let isOn = states.first?.automaticRenewal
        if let isOn {
            LastKnownAutomaticRenewal.save(isOn, pairingIdentityID: identity.id)
        } else if !states.isEmpty {
            return await leaveItToAnOlderComputer(states, pairingIdentity: identity)
        }
        let candidates = isOn == true ? states.filter(\.asksInBackground) : []
        var requestedApps: [String] = []
        var failedCount = 0
        var unconfirmedCount = 0
        var waiting: [String] = []
        var endedCount = 0

        renewals: for state in candidates {
            if Task.isCancelled {
                guard isCurrentPairingIdentity(identity) else { return false }
                persistAttemptSummary(
                    pairingIdentity: identity,
                    candidates: candidates.count,
                    requested: requestedApps.count,
                    failed: failedCount,
                    unconfirmed: unconfirmedCount,
                    ended: endedCount,
                    cancelled: true
                )
                return false
            }

            // The app looks for these by their key when it is open again.
            let order = UnansweredOrder(
                key: UUID().uuidString,
                pairingId: identity.id,
                work: .renewal(appId: state.installedAppId),
                appName: state.appName,
                deviceName: ""
            )
            do {
                let receipt = try await UnansweredOrders.send(order) { key in
                    try await api.triggerRefresh(
                        baseURL: identity.baseURL,
                        token: identity.token,
                        installId: state.installedAppId,
                        idempotencyKey: key,
                        inBackground: true
                    )
                }
                guard isCurrentPairingIdentity(identity) else { return false }
                switch receipt.progress {
                case .nothingToDo: break
                case .waitsOrRuns:
                    requestedApps.append(state.appName)
                    waiting.append(state.appName)
                case .done: requestedApps.append(state.appName)
                case .failed: endedCount += 1
                }
            } catch HelperAPIError.commandRejected(_, "AUTOMATIC_RENEWAL_OFF", _) {
                // It went off since the computer gave the list. Not a failure, and it counts for the rest too.
                guard isCurrentPairingIdentity(identity) else { return false }
                LastKnownAutomaticRenewal.save(false, pairingIdentityID: identity.id)
                break renewals
            } catch {
                if isUnauthorized(error) {
                    await revokePairingAuthority(identity)
                    return false
                }
                guard isCurrentPairingIdentity(identity) else { return false }
                // Found out in another way meanwhile, or iOS stops this.
                if case HelperAPIError.notSent = error {
                    if Task.isCancelled { break renewals }
                    continue
                }
                if await UnansweredOrders.isInDoubt(order) { unconfirmedCount += 1 } else { failedCount += 1 }
            }
        }

        guard isCurrentPairingIdentity(identity) else { return false }

        persistAttemptSummary(
            pairingIdentity: identity,
            candidates: candidates.count,
            requested: requestedApps.count,
            failed: failedCount,
            unconfirmed: unconfirmedCount,
            ended: endedCount,
            cancelled: Task.isCancelled
        )

        if !waiting.isEmpty {
            await postRefreshQueuedNotification(waiting, pairingIdentity: identity)
        }
        guard isCurrentPairingIdentity(identity) else { return false }
        let problems = [
            failedCount > 0 ? "Your computer did not take \(failedCount) renewal\(failedCount == 1 ? "" : "s")." : nil,
            unconfirmedCount > 0 ? "It did not answer for \(unconfirmedCount) renewal\(unconfirmedCount == 1 ? ", so it" : "s, so they") may be running." : nil,
            endedCount > 0 ? "\(endedCount) renewal\(endedCount == 1 ? "" : "s") failed on your computer." : nil,
        ].compactMap { $0 }
        if !problems.isEmpty, !Task.isCancelled {
            await postRefreshFailureNotification((problems + ["Open SideLink to see how things are."]).joined(separator: " "), pairingIdentity: identity)
        }

        return problems.isEmpty && !Task.isCancelled
    }

    /// An older computer takes this for a press, renews also while automatic renewal is off there, and does the same key
    /// twice. So nothing is sent, and the person hears once that it has to be updated.
    private func leaveItToAnOlderComputer(_ states: [AutoRefreshStateDTO], pairingIdentity identity: PairingCredentialStorage.StoredIdentity) async -> Bool {
        persistAttemptSummary(pairingIdentity: identity, isTooOld: true)
        if states.contains(where: \.asksInBackground), UserDefaults.standard.string(forKey: Self.toldToUpdateKey) != identity.id {
            UserDefaults.standard.set(identity.id, forKey: Self.toldToUpdateKey)
            await postRefreshFailureNotification("SideLink on your computer is too old to be asked from here. Update it there.", pairingIdentity: identity)
        }
        return true
    }

    private func currentPairingIdentity() -> PairingCredentialStorage.StoredIdentity? {
        guard let stored = loadStoredPairingIdentity(),
              !PairingCredentialStorage.isRevoked(identityID: stored.id)
        else { return nil }
        return stored
    }

    private func isCurrentPairingIdentity(_ identity: PairingCredentialStorage.StoredIdentity) -> Bool {
        currentPairingIdentity() == identity
    }

    private func isUnauthorized(_ error: Error) -> Bool {
        guard let apiError = error as? HelperAPIError,
              case .unauthorized = apiError
        else { return false }
        return true
    }

    private func revokePairingAuthority(_ identity: PairingCredentialStorage.StoredIdentity) async {
        PairingCredentialStorage.markRevoked(identityID: identity.id)
        _ = revokeStoredPairingIdentity(identity)
        clearAttemptSummary(pairingIdentity: identity)
        await removeRefreshNotifications(pairingIdentity: identity)
    }

    private func postRefreshQueuedNotification(
        _ apps: [String],
        pairingIdentity identity: PairingCredentialStorage.StoredIdentity
    ) async {
        await requestNotificationAuthorizationIfNeeded()
        guard isCurrentPairingIdentity(identity) else { return }

        let content = UNMutableNotificationContent()
        content.title = "Asked your computer to renew"
        content.body = apps.count == 1
            ? "\(apps[0]) may be waiting in line or already in progress."
            : "\(apps.count) apps may be waiting in line or already in progress."
        content.sound = .default

        let request = UNNotificationRequest(
            identifier: queuedNotificationIdentifier(pairingIdentity: identity),
            content: content,
            trigger: nil
        )
        do {
            try await notificationCenter.add(request)
        } catch {
            return
        }
        guard isCurrentPairingIdentity(identity) else {
            await removeRefreshNotifications(pairingIdentity: identity)
            return
        }
    }

    private func postRefreshFailureNotification(
        _ words: String,
        pairingIdentity identity: PairingCredentialStorage.StoredIdentity
    ) async {
        await requestNotificationAuthorizationIfNeeded()
        guard isCurrentPairingIdentity(identity) else { return }

        let content = UNMutableNotificationContent()
        content.title = "Some apps may not be renewed"
        content.body = words
        content.sound = .default

        let request = UNNotificationRequest(
            identifier: failureNotificationIdentifier(pairingIdentity: identity),
            content: content,
            trigger: nil
        )
        do {
            try await notificationCenter.add(request)
        } catch {
            return
        }
        guard isCurrentPairingIdentity(identity) else {
            await removeRefreshNotifications(pairingIdentity: identity)
            return
        }
    }

    private func queuedNotificationIdentifier(
        pairingIdentity identity: PairingCredentialStorage.StoredIdentity
    ) -> String {
        "sidelink.refresh.\(identity.id).queued"
    }

    private func failureNotificationIdentifier(
        pairingIdentity identity: PairingCredentialStorage.StoredIdentity
    ) -> String {
        "sidelink.refresh.\(identity.id).failure"
    }

    private func removeRefreshNotifications(
        pairingIdentity identity: PairingCredentialStorage.StoredIdentity
    ) async {
        let identifiers = [
            queuedNotificationIdentifier(pairingIdentity: identity),
            failureNotificationIdentifier(pairingIdentity: identity),
        ]
        await notificationCenter.removePendingNotificationRequests(withIdentifiers: identifiers)
        await notificationCenter.removeDeliveredNotifications(withIdentifiers: identifiers)
    }

    private func persistAttemptSummary(
        pairingIdentity identity: PairingCredentialStorage.StoredIdentity,
        candidates: Int = 0,
        requested: Int = 0,
        failed: Int = 0,
        unconfirmed: Int = 0,
        ended: Int = 0,
        cancelled: Bool = false,
        couldNotAsk: Bool = false,
        isTooOld: Bool = false
    ) {
        let summary = BackgroundRefreshAttemptSummary(
            pairingIdentityID: identity.id,
            attemptedAt: ISO8601DateFormatter().string(from: Date()),
            candidates: candidates,
            requested: requested,
            failed: failed,
            cancelled: cancelled,
            unconfirmed: unconfirmed,
            couldNotAsk: couldNotAsk,
            ended: ended > 0 ? ended : nil,
            isTooOld: isTooOld
        )
        if let data = try? JSONEncoder().encode(summary) {
            UserDefaults.standard.set(data, forKey: attemptSummaryKey)
        }
    }

    private func clearAttemptSummary() {
        UserDefaults.standard.removeObject(forKey: attemptSummaryKey)
    }

    private func clearAttemptSummary(pairingIdentity identity: PairingCredentialStorage.StoredIdentity) {
        guard let data = UserDefaults.standard.data(forKey: attemptSummaryKey),
              let summary = try? JSONDecoder().decode(BackgroundRefreshAttemptSummary.self, from: data),
              summary.pairingIdentityID == identity.id
        else { return }
        clearAttemptSummary()
    }
}
#else
final class BackgroundRefreshCoordinator {
    static let shared = BackgroundRefreshCoordinator()
    func registerTasks() {}
    func requestNotificationAuthorizationIfNeeded() async {}
    func scheduleAppRefresh() {}
    func latestAttemptSummary() -> BackgroundRefreshAttemptSummary? { nil }
}
#endif
