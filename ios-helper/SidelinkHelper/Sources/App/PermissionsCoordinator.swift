import SwiftUI
import UserNotifications
#if canImport(UIKit)
import UIKit
#endif

enum SidelinkPermissionState: String {
    case unknown
    case requesting
    /// iOS gave no answer. It tells an app only when it is refused, or when something is found.
    case unconfirmed
    case granted
    case denied
    case unavailable

    var statusLabel: String {
        switch self {
        case .unknown:
            return "Not asked yet"
        case .requesting:
            return "Asking"
        case .unconfirmed:
            return "Not confirmed"
        case .granted:
            return "Allowed"
        case .denied:
            return "Not allowed"
        case .unavailable:
            return "Not available"
        }
    }

    var actionLabel: String {
        switch self {
        case .unknown:
            return "Allow"
        case .requesting:
            return "Asking…"
        case .unconfirmed:
            return "Check Again"
        case .granted:
            return "Allowed"
        case .denied:
            return "Open Settings"
        case .unavailable:
            return "Not available"
        }
    }

    var tint: Color {
        switch self {
        case .granted:
            return .slSuccess
        case .denied:
            return .slDanger
        case .requesting:
            return .slAccent2
        case .unavailable:
            return .slMuted
        case .unknown, .unconfirmed:
            return .slWarning
        }
    }

    var isResolved: Bool {
        self == .granted || self == .denied || self == .unavailable
    }

    var isGranted: Bool {
        self == .granted
    }
}

@MainActor
final class PermissionCoordinator: ObservableObject {
    static let shared = PermissionCoordinator()

    @Published private(set) var notifications: SidelinkPermissionState = .unknown
    @Published private(set) var localNetwork: SidelinkPermissionState = .unknown
    @Published private(set) var backgroundRefresh: SidelinkPermissionState = .unknown

    /// An older version saved "granted" under another name also when iOS had said nothing.
    static let localNetworkStateKey = "sidelink.permission.local-network.answer"
    private let startLocalNetworkProbe: (@escaping @Sendable (LocalNetworkProbe.Answer) -> Void) -> any LocalNetworkProbing
    private let localNetworkPatience: TimeInterval
    private var localNetworkProbe: (any LocalNetworkProbing)?
    private var localNetworkProbeID: UUID?
    private var localNetworkTimeout: DispatchWorkItem?

    init(
        localNetworkPatience: TimeInterval = 12,
        startLocalNetworkProbe: @escaping (@escaping @Sendable (LocalNetworkProbe.Answer) -> Void) -> any LocalNetworkProbing = { LocalNetworkProbe(onAnswer: $0) }
    ) {
        self.localNetworkPatience = localNetworkPatience
        self.startLocalNetworkProbe = startLocalNetworkProbe
        if let stored = UserDefaults.standard.string(forKey: Self.localNetworkStateKey),
           let state = SidelinkPermissionState(rawValue: stored) {
            localNetwork = state
        }
    }

    func refreshStatuses() async {
        await refreshNotificationStatus()
        refreshBackgroundRefreshStatus()
    }

    func requestAllIfNeeded() async {
        // Fire local network first — it is non-blocking and the system dialog
        // can appear while the user responds to the subsequent await-ed dialogs.
        requestLocalNetworkIfNeeded(force: true)
        await requestNotificationsIfNeeded()
        refreshBackgroundRefreshStatus()
    }

    func requestNotificationsIfNeeded() async {
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        let current = Self.mapNotificationStatus(settings.authorizationStatus)
        notifications = current
        guard settings.authorizationStatus == .notDetermined else { return }

        notifications = .requesting
        _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
        await refreshNotificationStatus()
    }

    func requestLocalNetworkIfNeeded(force: Bool = false) {
        if !force, localNetworkProbe != nil {
            return
        }

        localNetworkTimeout?.cancel()
        localNetworkProbe?.cancel()
        localNetwork = .requesting

        // An answer of an earlier probe says nothing about this one.
        let id = UUID()
        localNetworkProbeID = id
        localNetworkProbe = startLocalNetworkProbe { [weak self] answer in
            Task { @MainActor in
                guard let self, self.localNetworkProbeID == id else { return }
                self.receiveLocalNetworkAnswer(answer)
            }
        }

        let timeout = DispatchWorkItem { [weak self] in
            Task { @MainActor in
                // iOS does not say whether it was allowed. The probe goes on, because the person may still be reading the question.
                guard let self, self.localNetworkProbeID == id, self.localNetwork == .requesting else { return }
                self.localNetwork = .unconfirmed
                UserDefaults.standard.set(self.localNetwork.rawValue, forKey: Self.localNetworkStateKey)
            }
        }
        localNetworkTimeout = timeout
        DispatchQueue.main.asyncAfter(deadline: .now() + localNetworkPatience, execute: timeout)
    }

    func openSystemSettings() {
#if canImport(UIKit)
        guard let settingsURL = URL(string: UIApplication.openSettingsURLString) else { return }
        UIApplication.shared.open(settingsURL)
#endif
    }

    private func refreshNotificationStatus() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        notifications = Self.mapNotificationStatus(settings.authorizationStatus)
    }

    private func refreshBackgroundRefreshStatus() {
#if canImport(UIKit)
        switch UIApplication.shared.backgroundRefreshStatus {
        case .available:
            backgroundRefresh = .granted
        case .denied, .restricted:
            backgroundRefresh = .denied
        @unknown default:
            backgroundRefresh = .unknown
        }
#else
        backgroundRefresh = .unavailable
#endif
    }

    private func receiveLocalNetworkAnswer(_ answer: LocalNetworkProbe.Answer) {
        switch answer {
        case .found: localNetwork = .granted
        case .denied: localNetwork = .denied
        case .failed: localNetwork = .unconfirmed
        }
        UserDefaults.standard.set(localNetwork.rawValue, forKey: Self.localNetworkStateKey)
        // After a no it goes on, and sees when the person says yes after all.
        guard answer != .denied else { return }
        localNetworkTimeout?.cancel()
        localNetworkProbe?.cancel()
        localNetworkProbe = nil
        localNetworkProbeID = nil
    }

    private static func mapNotificationStatus(_ status: UNAuthorizationStatus) -> SidelinkPermissionState {
        switch status {
        case .authorized, .provisional, .ephemeral:
            return .granted
        case .denied:
            return .denied
        case .notDetermined:
            return .unknown
        @unknown default:
            return .unknown
        }
    }
}
