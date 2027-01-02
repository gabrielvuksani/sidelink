import Foundation
import SwiftUI

struct TodayInteractionPolicy {
    let hasPairingCredential: Bool
    let hasCurrentCommandAuthority: Bool
    let isLoading: Bool

    var canInspectOperation: Bool {
        hasPairingCredential
    }

    /// A task needs the computer, every other place is in this app.
    func canOpen(_ target: DailyOperationsTargetDTO) -> Bool {
        target.kind != "job" || canInspectOperation
    }

    var canIssueCommand: Bool {
        hasPairingCredential && hasCurrentCommandAuthority && !isLoading
    }
}

enum TodayLedgerTone {
    case accent
    case success
    case warning
    case danger
    case neutral

    var color: Color {
        switch self {
        case .accent: return .slAccent
        case .success: return .slSuccess
        case .warning: return .slWarning
        case .danger: return .slDanger
        case .neutral: return .secondary
        }
    }
}

/// The colour that goes with `installStatusLabel`. Where nothing was done, nothing has worked and nothing has failed.
func installStatusTone(_ status: String, outcome: String?) -> TodayLedgerTone {
    switch status {
    case "queued", "running": return .accent
    case "completed": return outcome == "not_needed" ? .neutral : .success
    case "failed": return .danger
    default: return .warning
    }
}

struct TodayLedgerSectionHeader: View {
    let title: String
    let detail: String

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            // Fixed colours: .primary and .secondary count from the grey that a list gives its headings.
            Text(title)
                .font(.headline)
                .foregroundStyle(Color(uiColor: .label))
                .textCase(nil)
            Text(detail)
                .font(.caption)
                .foregroundStyle(Color.slMuted)
                .textCase(nil)
        }
        .padding(.bottom, 2)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

struct TodayAuthorityStrip: View {
    let notice: ComputerNotice

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: notice.systemImage)
                .font(.body.weight(.semibold))
                .foregroundStyle(notice.tone.color)
                .sidelinkIconColumn()
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 4) {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(notice.title)
                            .font(.subheadline.weight(.semibold))
                        if let badge = notice.badge {
                            TodayStatusBadge(label: badge, tone: notice.tone)
                        }
                    }
                    .fixedSize(horizontal: true, vertical: false)

                    VStack(alignment: .leading, spacing: 6) {
                        Text(notice.title)
                            .font(.subheadline.weight(.semibold))
                        if let badge = notice.badge {
                            TodayStatusBadge(label: badge, tone: notice.tone)
                        }
                    }
                }

                Text(notice.detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)

                if let lastChecked {
                    lastChecked
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }

            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private var lastChecked: Text? {
        switch notice.checked {
        case .at(let date): return Text("Last checked ") + Text(date, format: .relative(presentation: .named))
        case .never: return Text("Not checked yet")
        case .notKnown: return Text("Time unknown")
        case .unsaid: return nil
        }
    }
}

struct TodayActionRow: View {
    let action: DailyOperationsActionDTO
    let enabled: Bool
    let onOpen: () -> Void

    var body: some View {
        Button(action: onOpen) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: icon)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(tone.color)
                    .sidelinkIconColumn()
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 4) {
                    Text(action.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                    Text(action.detail)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    HStack(spacing: 4) {
                        Text(action.action)
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Color.slAccent)
                }

                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.55)
        .accessibilityHint(enabled ? "Opens the related SideLink screen." : "Pair with your computer to see more.")
    }

    private var tone: TodayLedgerTone {
        switch action.tone {
        case "critical": return .danger
        case "warning": return .warning
        default: return .accent
        }
    }

    private var icon: String {
        if action.target.kind == "job" { return "terminal.fill" }
        if action.tone == "critical" { return "exclamationmark.octagon.fill" }
        return "exclamationmark.triangle.fill"
    }
}

struct TodayOperationReceiptRow: View {
    let operation: DailyOperationDTO
    let recent: Bool
    let canInspect: Bool
    let canCancel: Bool
    let commandDisabledReason: String?
    let onOpen: () -> Void
    let onCancel: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button(action: onOpen) {
                VStack(alignment: .leading, spacing: 9) {
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            receiptIdentity
                            TodayStatusBadge(label: statusLabel, tone: statusTone)
                        }
                        .fixedSize(horizontal: true, vertical: false)

                        VStack(alignment: .leading, spacing: 2) {
                            receiptIdentity
                            TodayStatusBadge(label: statusLabel, tone: statusTone)
                        }
                    }

                    receiptField(
                        label: "Device",
                        value: operation.deviceName,
                        systemImage: "iphone"
                    )
                    receiptField(
                        label: recent ? "Last step" : "Current step",
                        value: stepLabel,
                        systemImage: "arrow.triangle.branch"
                    )

                    HStack(spacing: 5) {
                        Image(systemName: "clock")
                            .accessibilityHidden(true)
                        if let updatedAt = todayLedgerDate(from: operation.updatedAt) {
                            Text("Updated")
                            Text(updatedAt, style: .relative)
                        } else {
                            Text("Time unknown")
                        }
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!canInspect)
            .opacity(canInspect ? 1 : 0.7)
            .accessibilityHint(canInspect ? "Opens this." : "Pair with your computer to see more.")

            if !recent, operation.eligibleCommands.contains("cancel") {
                Divider()
                Button(role: .destructive, action: onCancel) {
                    Label("Cancel", systemImage: "xmark.circle")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!canCancel)

                if !canCancel, let commandDisabledReason {
                    Text(commandDisabledReason)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    @ViewBuilder
    private func receiptField(label: String, value: String, systemImage: String) -> some View {
        // Not a Label: a list gives its title no width here, and the row grows to several times its height.
        let name = HStack(spacing: 5) {
            Image(systemName: systemImage)
                .accessibilityHidden(true)
            Text(label)
        }
        .foregroundStyle(.secondary)

        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                name
                Spacer(minLength: 8)
                Text(value)
                    .foregroundStyle(.primary)
            }

            VStack(alignment: .leading, spacing: 2) {
                name
                Text(value)
                    .foregroundStyle(.primary)
            }
        }
        .font(.caption)
    }

    private var receiptIdentity: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(operation.appName)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.primary)
            Text("\(operationLabel) · #\(shortJobID)")
                .font(.caption2.monospacedDigit())
                .foregroundStyle(.secondary)
        }
    }

    private var shortJobID: String {
        String(operation.jobId.prefix(8))
    }

    private var operationLabel: String {
        (InstallOperationKind(rawValue: operation.operation) ?? .install).noun
    }

    private var stepLabel: String {
        guard let currentStep = operation.currentStep, !currentStep.isEmpty else {
            return operation.detail
        }
        return installStepLabel(currentStep)
    }

    private var statusLabel: String {
        installStatusLabel(operation.status, outcome: operation.outcome, reason: operation.outcomeReason)
    }

    private var statusTone: TodayLedgerTone {
        installStatusTone(operation.status, outcome: operation.outcome)
    }
}

/// One tracked app on Today: when its signature runs out and whether renewal is due.
struct TodayAppExpiry: Identifiable {
    enum Status {
        case upToDate
        case due
        case renewing
        case expired
        case mayNotOpen
        case needsReview
    }

    let id: String
    let appName: String
    let deviceName: String?
    let expiresAt: Date?
    let status: Status
    let target: DailyOperationsTargetDTO

    /// "Renew now" helps apps that are due. One that needs review waits for its owner instead.
    var canRenewNow: Bool {
        status == .due || status == .expired || status == .mayNotOpen
    }

    /// Merges the host's installed-app inventory with the snapshot's expiry
    /// pressure. Pressure entries win for status because the host computed
    /// them against its renewal horizon; apps outside the horizon are up to date.
    static func list(
        installedApps: [InstalledAppDTO],
        expiryPressure: [DailyOperationsExpiryDTO],
        deviceNames: [String: String],
        now: Date = Date()
    ) -> [TodayAppExpiry] {
        let pressureById = Dictionary(expiryPressure.map { ($0.installedAppId, $0) }, uniquingKeysWith: { first, _ in first })
        let tracked = installedApps.filter { ($0.status ?? "active") == "active" }

        let fromInventory = tracked.map { app -> TodayAppExpiry in
            let pressure = pressureById[app.id]
            let expiresAt = todayLedgerDate(from: pressure?.expiresAt ?? app.expiresAt)
            return TodayAppExpiry(
                id: app.id,
                appName: app.appName ?? app.bundleId,
                deviceName: pressure?.deviceName ?? deviceNames[app.deviceUdid],
                expiresAt: expiresAt,
                status: status(
                    pressure: pressure,
                    repairRequired: app.renewalStop != nil,
                    expired: expiresAt.map { $0 <= now } ?? false,
                    certificateEnded: app.mayNotOpen
                ),
                target: DailyOperationsTargetDTO(kind: "installed_app", jobId: nil, installedAppId: app.id)
            )
        }

        let inventoryIds = Set(tracked.map(\.id))
        let pressureOnly = expiryPressure
            .filter { !inventoryIds.contains($0.installedAppId) }
            .map { pressure in
                TodayAppExpiry(
                    id: pressure.installedAppId,
                    appName: pressure.appName,
                    deviceName: pressure.deviceName,
                    expiresAt: todayLedgerDate(from: pressure.expiresAt),
                    status: status(pressure: pressure, repairRequired: false, expired: pressure.expired, certificateEnded: false),
                    target: pressure.target
                )
            }

        // An app that may not open has nothing left, whatever its date says.
        func end(_ app: TodayAppExpiry) -> Date {
            app.status == .mayNotOpen ? .distantPast : app.expiresAt ?? .distantFuture
        }
        return (fromInventory + pressureOnly).sorted { end($0) < end($1) }
    }

    private static func status(
        pressure: DailyOperationsExpiryDTO?,
        repairRequired: Bool,
        expired: Bool,
        certificateEnded: Bool
    ) -> Status {
        if pressure?.recoveryInFlight == true { return .renewing }
        if repairRequired { return .needsReview }
        if pressure?.certificateEnded == true || certificateEnded { return .mayNotOpen }
        if pressure?.expired == true || expired { return .expired }
        if pressure != nil { return .due }
        return .upToDate
    }
}

struct TodayAppExpiryRow: View {
    let app: TodayAppExpiry
    let onOpen: () -> Void

    var body: some View {
        Button(action: onOpen) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: icon)
                    .foregroundStyle(tone.color)
                    .sidelinkIconColumn()
                    .accessibilityHidden(true)

                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .top, spacing: 10) {
                        identity
                        TodayStatusBadge(label: statusLabel, tone: tone)
                    }
                    .fixedSize(horizontal: true, vertical: false)

                    VStack(alignment: .leading, spacing: 6) {
                        identity
                        TodayStatusBadge(label: statusLabel, tone: tone)
                    }
                }

                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityHint("Opens the installed app.")
    }

    private var identity: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(app.appName)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.primary)
            expiryText
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private var expiryText: Text {
        let device = app.deviceName.map { " · \($0)" } ?? ""
        if app.status == .mayNotOpen {
            return Text("Its certificate has ended\(device)")
        }
        guard let expiresAt = app.expiresAt else {
            return Text("Expiry date unknown\(device)")
        }
        let prefix = app.status == .expired ? "Expired" : "Expires"
        return Text("\(prefix) ") + Text(expiresAt, format: .relative(presentation: .named)) + Text(device)
    }

    private var tone: TodayLedgerTone {
        switch app.status {
        case .upToDate: return .success
        case .due: return .warning
        case .renewing: return .accent
        case .expired, .mayNotOpen, .needsReview: return .danger
        }
    }

    private var icon: String {
        switch app.status {
        case .upToDate: return "checkmark.circle.fill"
        case .due: return "clock"
        case .renewing: return "arrow.triangle.2.circlepath"
        case .expired, .mayNotOpen: return "exclamationmark.octagon.fill"
        case .needsReview: return "exclamationmark.triangle.fill"
        }
    }

    private var statusLabel: String {
        switch app.status {
        case .upToDate: return "Up to date"
        case .due: return "Renewal due"
        case .renewing: return "Renewal started"
        case .expired: return "Expired"
        case .mayNotOpen: return "May not open"
        case .needsReview: return "Needs you"
        }
    }
}

/// The newest terminal receipt, phrased as what happened to the app.
struct TodayLatestOutcome: View {
    let operation: DailyOperationDTO

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: icon)
                .font(.body.weight(.semibold))
                .foregroundStyle(tone.color)
                .sidelinkIconColumn()
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 2) {
                Text(sentence)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.primary)
                if let updatedAt = todayLedgerDate(from: operation.updatedAt) {
                    (Text(detailPrefix) + Text(updatedAt, format: .relative(presentation: .named)))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private var isNotNeeded: Bool {
        operation.status == "completed" && operation.outcome == "not_needed"
    }

    private var sentence: String {
        let app = operation.appName
        switch operation.status {
        case "completed":
            if isNotNeeded {
                switch operation.outcomeReason {
                case "deactivated": return "\(app) is deactivated"
                case "active": return "\(app) is active already"
                case "too_early": return "Too early to renew \(app)"
                case "not_due", nil: return "\(app) is not due yet"
                default: return "Nothing was done with \(app)"
                }
            }
            switch operation.operation {
            case "refresh", "reactivation", "repair": return "\(app) renewed"
            default: return "\(app) installed"
            }
        case "failed":
            return "\(InstallOperationKind(rawValue: operation.operation)?.noun ?? "Task") failed: \(app)"
        default:
            return operation.title
        }
    }

    private var detailPrefix: String {
        if isNotNeeded { return "Checked by your computer " }
        return operation.status == "failed" ? "Stopped " : "Finished "
    }

    private var tone: TodayLedgerTone {
        installStatusTone(operation.status, outcome: operation.outcome)
    }

    private var icon: String {
        if operation.status == "failed" { return "xmark.octagon.fill" }
        return isNotNeeded ? "calendar.badge.checkmark" : "checkmark.seal.fill"
    }
}

struct TodayQuotaPressureRow: View {
    let quota: DailyOperationsQuotaDTO
    let onOpen: () -> Void

    var body: some View {
        Button(action: onOpen) {
            VStack(alignment: .leading, spacing: 7) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 10) {
                        quotaTitle
                        quotaValue
                    }
                    .fixedSize(horizontal: true, vertical: false)

                    VStack(alignment: .leading, spacing: 4) {
                        quotaTitle
                        quotaValue
                    }
                }
                ProgressView(value: max(0, min(1, quota.ratio)))
                    .tint(tone.color)
                    .accessibilityLabel("New App IDs This Week")
                    .accessibilityValue("\(quota.used) of \(quota.limit)")
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint("Opens Settings.")
    }

    private var quotaTitle: some View {
        Text("New App IDs This Week")
            .font(.subheadline)
            .foregroundStyle(.primary)
    }

    private var quotaValue: some View {
        Text("\(quota.used) of \(quota.limit)")
            .font(.subheadline.weight(.semibold).monospacedDigit())
            .foregroundStyle(tone.color)
    }

    private var tone: TodayLedgerTone {
        switch quota.tone {
        case "critical": return .danger
        case "warning": return .warning
        default: return .accent
        }
    }
}

struct TodayStatusBadge: View {
    let label: String
    let tone: TodayLedgerTone

    var body: some View {
        Text(label)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(tone.color)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .overlay {
                Capsule()
                    .stroke(tone.color, lineWidth: 1)
            }
            .fixedSize()
    }
}

func todayLedgerDate(from raw: String) -> Date? {
    let fractionalParser = ISO8601DateFormatter()
    fractionalParser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return fractionalParser.date(from: raw) ?? ISO8601DateFormatter().date(from: raw)
}
