import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

struct TodayTab: View {
    @ObservedObject var model: HelperViewModel
    let onNavigate: (DailyOperationsTargetDTO) -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var commandsEnabled: Bool {
        !model.dailyOperationsAreStale
    }

    private var versionedJobCommandsEnabled: Bool {
        commandsEnabled && model.supportsExactJobCommandPreconditions
    }

    private var interactionPolicy: TodayInteractionPolicy {
        model.todayInteractionPolicy
    }

    var body: some View {
        NavigationStack {
            List {
                overviewSection

                if let message = model.dailyOperationsError, model.dailyOperations != nil {
                    updateFailureSection(message)
                }

                UnansweredOrdersSection(model: model)

                if let snapshot = model.dailyOperations {
                    let apps = trackedApps(snapshot)
                    actionSection(snapshot)
                    appsSection(snapshot, apps: apps)
                    if !snapshot.operations.isEmpty {
                        operationsSection(snapshot)
                    }
                    if apps.contains(where: \.canRenewNow) {
                        hostCommandSection
                    }
                    recentSection(snapshot)
                    activitySection
                    connectionSection(snapshot)
                } else {
                    if !model.todayOnlyNeedsAnUpdate { unavailableSection }
                    activitySection
                    connectionOnlySection
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.visible)
            .background(Color(uiColor: .systemGroupedBackground))
            .refreshable {
                await model.refreshAll()
            }
            .navigationTitle("Today")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await model.refreshAll() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .frame(minWidth: 44, minHeight: 44)
                    }
                    .disabled(model.isLooking)
                    .accessibilityLabel("Refresh Today")
                }
            }
        }
    }

    private var overviewSection: some View {
        Section {
            VStack(alignment: .leading, spacing: 6) {
                Text(model.dailyOperations.map(statusHeadline) ?? (model.todayOnlyNeedsAnUpdate ? "Update SideLink on Your Computer" : "Your Apps"))
                    .font(dynamicTypeSize.isAccessibilitySize ? .headline.bold() : .title2.bold())
                    .foregroundStyle(.primary)
                Text(model.todaySummary)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                if model.dailyOperations != nil, !commandsEnabled {
                    Label(lastKnownNotice, systemImage: "clock.badge.exclamationmark")
                        .labelStyle(.sidelinkMessage)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Color.slWarning)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)

            if let latest = model.dailyOperations?.recentOutcomes.first {
                TodayLatestOutcome(operation: latest)
            }
        }
    }

    private var lastKnownNotice: String {
        if let generatedAt = model.dailyOperations.flatMap({ todayLedgerDate(from: $0.generatedAt) }) {
            return "This is from \(generatedAt.formatted(.relative(presentation: .named))). \(model.lastKnownReason)"
        }
        return "This may be out of date. \(model.lastKnownReason)"
    }

    /// Plain answer to "will my apps keep working?", derived only from the snapshot.
    private func statusHeadline(_ snapshot: DailyOperationsSnapshotDTO) -> String {
        let actions = snapshot.actions.count
        if actions > 0 {
            return actions == 1 ? "1 thing needs you" : "\(actions) things need you"
        }
        let expired = snapshot.expiryPressure.filter { $0.expired && !$0.recoveryInFlight }.count
        if expired > 0 {
            return expired == 1 ? "1 app has expired" : "\(expired) apps have expired"
        }
        if !snapshot.operations.isEmpty {
            let count = snapshot.operations.count
            return count == 1 ? "Your computer is working on 1 app" : "Your computer is working on \(count) apps"
        }
        let due = snapshot.expiryPressure.count
        if due > 0 {
            return due == 1 ? "1 app is due for renewal" : "\(due) apps are due for renewal"
        }
        return snapshot.fleet.apps.active == 0 ? "No apps yet" : "All apps are up to date"
    }

    private var authorityStrip: some View {
        TodayAuthorityStrip(notice: model.todayNotice)
    }

    private func updateFailureSection(_ message: String) -> some View {
        Section {
            Label {
                VStack(alignment: .leading, spacing: 3) {
                    Text("This could not be updated")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                    Text(message)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } icon: {
                Image(systemName: model.problemImage)
                    .foregroundStyle(Color.slWarning)
            }
            .labelStyle(.sidelinkMessage)
            .accessibilityElement(children: .combine)
        }
    }

    private func actionSection(_ snapshot: DailyOperationsSnapshotDTO) -> some View {
        Section {
            if snapshot.actions.isEmpty {
                Label {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Nothing needs you")
                            .font(.subheadline.weight(.semibold))
                        Text("SideLink tells you here when something does.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                } icon: {
                    Image(systemName: "minus.circle")
                        .foregroundStyle(.secondary)
                }
                .labelStyle(.sidelinkMessage)
                .accessibilityElement(children: .combine)
            } else {
                ForEach(snapshot.actions) { action in
                    TodayActionRow(
                        action: action,
                        enabled: interactionPolicy.canOpen(action.target),
                        onOpen: { perform(target: action.target) }
                    )
                }
            }
        } header: {
            TodayLedgerSectionHeader(
                title: "Needs You",
                detail: snapshot.actions.isEmpty
                    ? "Nothing now."
                    : snapshot.actions.count == 1 ? "1 item" : "\(snapshot.actions.count) items, most important first."
            )
        } footer: {
            if let footer = model.todayNeedsYouFooter {
                Text(footer)
                    .foregroundStyle(Color.slMuted)
            }
        }
    }

    private var hostCommandSection: some View {
        Section {
            Button {
                Task { await model.refreshAllApps() }
            } label: {
                Label {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Renew Now")
                            .font(.headline)
                        Text("Your computer does the work")
                            .font(.caption)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                } icon: {
                    Image(systemName: "arrow.triangle.2.circlepath")
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            }
            .sidelinkProminentButton()
            .controlSize(.large)
            .disabled(!interactionPolicy.canIssueCommand)

            if let reason = model.todayCommandsUnavailableReason {
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        } header: {
            TodayLedgerSectionHeader(
                title: "Renew",
                detail: "Your computer signs the apps that are due and installs them again, on every device. This device only asks for it."
            )
        }
    }

    private func operationsSection(_ snapshot: DailyOperationsSnapshotDTO) -> some View {
        Section {
            ForEach(snapshot.operations) { operation in
                TodayOperationReceiptRow(
                    operation: operation,
                    recent: false,
                    canInspect: interactionPolicy.canInspectOperation,
                    canCancel: versionedJobCommandsEnabled && !model.isLoading,
                    commandDisabledReason: jobCommandDisabledReason,
                    onOpen: {
                        Task { await model.openDailyOperation(jobId: operation.jobId) }
                    },
                    onCancel: {
                        Task {
                            await model.cancelDailyOperation(
                                jobId: operation.jobId,
                                expectedRevision: operation.revision,
                                expectedUpdatedAt: operation.updatedAt
                            )
                        }
                    }
                )
            }
        } header: {
            TodayLedgerSectionHeader(
                title: "In Progress",
                detail: model.todayInProgressDetail
            )
        }
    }

    private var activitySection: some View {
        Section {
            NavigationLink {
                ActivityView(model: model)
            } label: {
                Label {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("View All Activity")
                            .font(.subheadline.weight(.semibold))
                        Text("Installs and renewals, and how they went.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                } icon: {
                    Image(systemName: "list.bullet.rectangle")
                        .foregroundStyle(Color.slAccent)
                }
                .frame(minHeight: 44)
            }
            .accessibilityHint("Shows what needs a code, what is in progress and how the last ones went.")
        }
    }

    private func trackedApps(_ snapshot: DailyOperationsSnapshotDTO) -> [TodayAppExpiry] {
        TodayAppExpiry.list(
            installedApps: model.installedApps,
            expiryPressure: snapshot.expiryPressure,
            deviceNames: Dictionary(model.devices.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
        )
    }

    private func appsSection(_ snapshot: DailyOperationsSnapshotDTO, apps: [TodayAppExpiry]) -> some View {
        Section {
            if apps.isEmpty {
                Label {
                    Text(snapshot.fleet.apps.active == 0
                        ? "No apps yet."
                        : "\(snapshot.fleet.apps.active) app\(snapshot.fleet.apps.active == 1 ? "" : "s"). None expires in the next \(snapshot.renewalWindowText).")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                } icon: {
                    Image(systemName: "checkmark.circle")
                        .foregroundStyle(snapshot.fleet.apps.active == 0 ? Color.secondary : Color.slSuccess)
                }
            } else {
                ForEach(apps) { app in
                    TodayAppExpiryRow(app: app, onOpen: { perform(target: app.target) })
                }
                ForEach(snapshot.dueNextSteps ?? [], id: \.self) { text in
                    Text(text)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }
        } header: {
            TodayLedgerSectionHeader(
                title: "Your Apps",
                detail: "A renewal is due \(snapshot.renewalWindowText) before an app expires."
            )
        }
    }

    private func connectionSection(_ snapshot: DailyOperationsSnapshotDTO) -> some View {
        Section {
            authorityStrip

            quotaRows(snapshot)

            LabeledContent("Apple Accounts", value: "\(snapshot.fleet.accounts.active) of \(snapshot.fleet.accounts.total) signed in")
            LabeledContent("Devices", value: "\(snapshot.fleet.devices.online) of \(snapshot.fleet.devices.detected) connected")
            LabeledContent("With Your Apps", value: "\(snapshot.fleet.devices.managed) device\(snapshot.fleet.devices.managed == 1 ? "" : "s")")
            LabeledContent("Apps", value: "\(snapshot.fleet.apps.active) active, \(snapshot.fleet.apps.total) in all")
            LabeledContent("Library", value: "\(snapshot.fleet.library.total) app file\(snapshot.fleet.library.total == 1 ? "" : "s")")

            // That it is paired and fine is about now.
            if commandsEnabled { readinessSummary(snapshot) }

            ForEach(snapshot.readiness.issues) { issue in
                Button {
                    perform(target: issue.target)
                } label: {
                    Label(issue.title, systemImage: "exclamationmark.triangle.fill")
                        .labelStyle(.sidelinkMessage)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Color.slWarning)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!interactionPolicy.canOpen(issue.target))
            }

            if let attempt = BackgroundRefreshCoordinator.shared.latestAttemptSummary() {
                backgroundAttemptReceipt(attempt)
            }
        } header: {
            TodayLedgerSectionHeader(
                title: "Your Computer",
                detail: "Whether it answers, and what it has."
            )
        }
    }

    private var connectionOnlySection: some View {
        Section {
            authorityStrip
        } header: {
            TodayLedgerSectionHeader(
                title: "Your Computer",
                detail: "Whether it answers."
            )
        }
    }

    @ViewBuilder
    private func quotaRows(_ snapshot: DailyOperationsSnapshotDTO) -> some View {
        if snapshot.quotaAvailability == "unknown" {
            LabeledContent("New App IDs This Week", value: "Not known")
        } else if snapshot.quotaPressure.isEmpty {
            LabeledContent("New App IDs This Week", value: "No limit known")
        } else {
            ForEach(snapshot.quotaPressure) { quota in
                TodayQuotaPressureRow(
                    quota: quota,
                    onOpen: { perform(target: quota.target) }
                )
            }
        }
    }

    private func readinessSummary(_ snapshot: DailyOperationsSnapshotDTO) -> some View {
        let presentation = readinessPresentation(snapshot.readiness.status)
        return Label {
            VStack(alignment: .leading, spacing: 3) {
                Text(presentation.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.primary)
                Text(readinessDetail(snapshot.readiness.helperPairing))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        } icon: {
            Image(systemName: presentation.icon)
                .foregroundStyle(presentation.tone.color)
        }
        .accessibilityElement(children: .combine)
    }

    private func backgroundAttemptReceipt(_ attempt: BackgroundRefreshAttemptSummary) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Label("Last Time in the Background", systemImage: "clock.arrow.circlepath")
                .font(.subheadline.weight(.semibold))
            Text(attempt.words)
                .font(.caption)
                .foregroundStyle(.secondary)
            if let attemptedAt = todayLedgerDate(from: attempt.attemptedAt) {
                Text("\(attemptedAt, style: .relative) ago. This counts requests, not renewals.")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            } else {
                Text("Time unknown. This counts requests, not renewals.")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private func recentSection(_ snapshot: DailyOperationsSnapshotDTO) -> some View {
        Section {
            if snapshot.recentOutcomes.isEmpty {
                Text("Finished installs and renewals show up here.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(snapshot.recentOutcomes) { operation in
                    TodayOperationReceiptRow(
                        operation: operation,
                        recent: true,
                        canInspect: interactionPolicy.canInspectOperation,
                        canCancel: false,
                        commandDisabledReason: nil,
                        onOpen: {
                            Task { await model.openDailyOperation(jobId: operation.jobId) }
                        },
                        onCancel: {}
                    )
                }
            }
        } header: {
            TodayLedgerSectionHeader(
                title: "Recent Results",
                detail: "Newest first."
            )
        }
    }

    private var unavailableSection: some View {
        Section {
            Label {
                VStack(alignment: .leading, spacing: 4) {
                    Text(model.todayMissing.title)
                        .font(.headline)
                    Text(model.todayMissing.detail)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            } icon: {
                Image(systemName: model.hasPairingCredential ? "desktopcomputer.trianglebadge.exclamationmark" : "link.badge.plus")
                    .foregroundStyle(Color.slAccent)
            }
            .labelStyle(.sidelinkMessage)
            .accessibilityElement(children: .combine)
        }
    }

    private var jobCommandDisabledReason: String? {
        if let reason = model.todayCommandsUnavailableReason {
            return reason
        }
        if !model.supportsExactJobCommandPreconditions {
            return "Update SideLink on your computer to cancel from here."
        }
        return nil
    }

    private func readinessPresentation(_ status: String) -> (title: String, icon: String, tone: TodayLedgerTone) {
        switch status {
        case "ready": return ("Setup is fine", "checkmark.circle.fill", .success)
        case "attention": return ("Setup needs attention", "exclamationmark.triangle.fill", .warning)
        default: return ("Setup not checked yet", "questionmark.circle", .neutral)
        }
    }

    private func readinessDetail(_ helperPairing: String) -> String {
        switch helperPairing {
        case "paired": return "Your computer says it is paired."
        case "unpaired": return "Your computer says it is not paired."
        default: return "Your computer has not said whether it is paired."
        }
    }

    private func perform(target: DailyOperationsTargetDTO) {
        if target.kind == "job", let jobId = target.jobId {
            Task { await model.openDailyOperation(jobId: jobId) }
            return
        }
        onNavigate(target)
    }
}
