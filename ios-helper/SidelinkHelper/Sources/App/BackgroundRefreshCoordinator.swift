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

    var words: String {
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
        self.api = api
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
        var isOn = true
        do {
            states = try await api.listAutoRefreshStates(baseURL: identity.baseURL, token: identity.token)
            guard isCurrentPairingIdentity(identity) else { return false }
            if let said = states.first?.automaticRenewal {
                isOn = said
                LastKnownAutomaticRenewal.save(said, pairingIdentityID: identity.id)
            } else if !states.isEmpty {
                // An older computer calls an app due whatever its setting is. Only its config says how that is.
                isOn = try await settingOfOlderComputer(identity)
                guard isCurrentPairingIdentity(identity) else { return false }
            }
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

        let candidates = isOn ? states.filter(\.asksInBackground) : []
        var requestedApps: [String] = []
        var failedCount = 0
        var unconfirmedCount = 0

        renewals: for state in candidates {
            if Task.isCancelled {
                guard isCurrentPairingIdentity(identity) else { return false }
                persistAttemptSummary(
                    pairingIdentity: identity,
                    candidates: candidates.count,
                    requested: requestedApps.count,
                    failed: failedCount,
                    unconfirmed: unconfirmedCount,
                    cancelled: true
                )
                return false
            }

            do {
                // The app looks for these by their key when it is open again.
                let order = UnansweredOrder(
                    key: UUID().uuidString,
                    pairingId: identity.id,
                    work: .renewal(appId: state.installedAppId),
                    appName: state.appName,
                    deviceName: ""
                )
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
                if receipt.job?.outcome != "not_needed" {
                    requestedApps.append(state.appName)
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
                if error.isRefusal { failedCount += 1 } else { unconfirmedCount += 1 }
            }
        }

        guard isCurrentPairingIdentity(identity) else { return false }

        persistAttemptSummary(
            pairingIdentity: identity,
            candidates: candidates.count,
            requested: requestedApps.count,
            failed: failedCount,
            unconfirmed: unconfirmedCount,
            cancelled: Task.isCancelled
        )

        if !requestedApps.isEmpty {
            await postRefreshQueuedNotification(requestedApps, pairingIdentity: identity)
        }
        guard isCurrentPairingIdentity(identity) else { return false }
        let problems = [
            failedCount > 0 ? "Your computer did not take \(failedCount) renewal\(failedCount == 1 ? "" : "s")." : nil,
            unconfirmedCount > 0 ? "It did not answer for \(unconfirmedCount) renewal\(unconfirmedCount == 1 ? ", so it" : "s, so they") may be running." : nil,
        ].compactMap { $0 }
        if !problems.isEmpty, !Task.isCancelled {
            await postRefreshFailureNotification((problems + ["Open SideLink to see how things are."]).joined(separator: " "), pairingIdentity: identity)
        }

        return problems.isEmpty && !Task.isCancelled
    }

    /// Without an answer, what it said last counts. If it never said anything, this fails and nothing is asked for.
    private func settingOfOlderComputer(_ identity: PairingCredentialStorage.StoredIdentity) async throws -> Bool {
        do {
            let isOn = try await api.fetchConfig(baseURL: identity.baseURL, token: identity.token).schedulerEnabled
            if isCurrentPairingIdentity(identity) {
                LastKnownAutomaticRenewal.save(isOn, pairingIdentityID: identity.id)
            }
            return isOn
        } catch {
            guard !isUnauthorized(error), let lastKnown = LastKnownAutomaticRenewal.load(pairingIdentityID: identity.id) else { throw error }
            return lastKnown
        }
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
        cancelled: Bool,
        couldNotAsk: Bool = false
    ) {
        let summary = BackgroundRefreshAttemptSummary(
            pairingIdentityID: identity.id,
            attemptedAt: ISO8601DateFormatter().string(from: Date()),
            candidates: candidates,
            requested: requested,
            failed: failed,
            cancelled: cancelled,
            unconfirmed: unconfirmed,
            couldNotAsk: couldNotAsk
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
