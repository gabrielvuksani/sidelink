import SwiftUI

struct ActivityView: View {
    @ObservedObject var model: HelperViewModel
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var projection: OperationActivityProjection {
        model.operationActivity
    }

    var body: some View {
        List {
            overviewSection

            if let message = model.activityError, !projection.isEmpty {
                updateFailureSection(message)
            }

            UnansweredOrdersSection(model: model)

            if projection.isEmpty {
                emptySection
            } else {
                receiptSection(
                    title: "Needs Attention",
                    detail: "Waiting for a code, or failed.",
                    jobs: projection.attention
                )
                receiptSection(
                    title: "Not Known",
                    detail: "This version of SideLink does not know their status. Update it to see more.",
                    jobs: projection.needsReview
                )
                receiptSection(
                    title: "In Progress",
                    detail: "Your computer is working on these, or will soon.",
                    jobs: projection.active
                )
                receiptSection(
                    title: "Recent Results",
                    detail: "Newest first.",
                    jobs: projection.recent
                )
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.visible)
        .background(Color(uiColor: .systemGroupedBackground))
        .navigationTitle("Activity")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable {
            await model.refreshOperationActivity()
        }
        .task {
            await model.refreshOperationActivity()
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await model.refreshOperationActivity() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .frame(minWidth: 44, minHeight: 44)
                }
                .disabled(model.isReadingActivity)
                .accessibilityLabel("Refresh Activity")
            }
        }
    }

    private var overviewSection: some View {
        let presentation = authorityPresentation

        return Section {
            VStack(alignment: .leading, spacing: 6) {
                Text("Installs and renewals")
                    .font(dynamicTypeSize.isAccessibilitySize ? .headline.bold() : .title2.bold())
                Text("What your computer is doing now, and how the last ones went.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)

            TodayAuthorityStrip(
                title: presentation.title,
                detail: presentation.detail,
                snapshotDate: model.activityLastSyncedAt,
                snapshotFallback: projection.isEmpty ? "Not checked yet" : "Time unknown",
                tone: presentation.tone,
                systemImage: presentation.systemImage,
                badge: presentation.badge
            )
        }
    }

    private var emptySection: some View {
        Section {
            LoadedList(state: model.loadState(.activity), isEmpty: true, isInCard: true, retry: model.refreshOperationActivity) {
                EmptyView()
            } empty: {
                Label {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Nothing Yet")
                            .font(.subheadline.weight(.semibold))
                        Text("Installs and renewals show up here when they start.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                } icon: {
                    Image(systemName: "tray")
                        .foregroundStyle(.secondary)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    @ViewBuilder
    private func receiptSection(
        title: String,
        detail: String,
        jobs: [InstallJobDetailDTO]
    ) -> some View {
        if !jobs.isEmpty {
            Section {
                ForEach(jobs) { job in
                    ActivityReceiptRow(
                        job: job,
                        authorityState: model.activityAuthorityState(for: job)
                    ) {
                        Task { await model.openDailyOperation(jobId: job.id) }
                    }
                }
            } header: {
                TodayLedgerSectionHeader(
                    title: title,
                    detail: detail
                )
            }
        }
    }

    private func updateFailureSection(_ message: String) -> some View {
        Section {
            Label {
                VStack(alignment: .leading, spacing: 3) {
                    Text("This could not be updated")
                        .font(.subheadline.weight(.semibold))
                    Text(message)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } icon: {
                Image(systemName: "wifi.exclamationmark")
                    .foregroundStyle(Color.slWarning)
            }
            .accessibilityElement(children: .combine)
        }
    }

    private var authorityPresentation: ActivityAuthorityPresentation {
        if model.isReadingActivity, model.activityLastSyncedAt == nil {
            return ActivityAuthorityPresentation(
                title: "Asking your computer",
                detail: "This takes a moment.",
                tone: .neutral,
                systemImage: "arrow.triangle.2.circlepath",
                badge: "Checking"
            )
        }
        if model.hasCurrentActivitySnapshot {
            return ActivityAuthorityPresentation(
                title: "Up to date",
                detail: "Your computer answered. What may be out of date says so.",
                tone: .success,
                systemImage: "checkmark.circle.fill",
                badge: nil
            )
        }
        if !projection.isEmpty {
            return ActivityAuthorityPresentation(
                title: "This may be out of date",
                detail: "You can look at everything. Your computer has to answer before you can do something here.",
                tone: .warning,
                systemImage: "clock.badge.exclamationmark",
                badge: "Out of date"
            )
        }
        if model.hasPairingCredential {
            return ActivityAuthorityPresentation(
                title: "Out of reach",
                detail: "Refresh when your computer is on and on the same network.",
                tone: .neutral,
                systemImage: "wifi.exclamationmark",
                badge: "Not checked"
            )
        }
        return ActivityAuthorityPresentation(
            title: "Not paired",
            detail: "Pair in Settings to see what your computer does.",
            tone: .neutral,
            systemImage: "link.badge.plus",
            badge: "Not checked"
        )
    }
}

private struct ActivityAuthorityPresentation {
    let title: String
    let detail: String
    let tone: TodayLedgerTone
    let systemImage: String
    let badge: String?
}

private struct ActivityReceiptRow: View {
    let job: InstallJobDetailDTO
    let authorityState: ActivityReceiptAuthorityState
    let onOpen: () -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        Button(action: onOpen) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: icon)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(tone.color)
                    .sidelinkIconColumn()
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 7) {
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            identity
                            Spacer(minLength: 8)
                            TodayStatusBadge(label: statusLabel, tone: tone)
                        }

                        VStack(alignment: .leading, spacing: 5) {
                            identity
                            TodayStatusBadge(label: statusLabel, tone: tone)
                        }
                    }

                    Text(job.detail)
                        .font(.caption)
                        .foregroundStyle(.secondary)

                    // Fresh is the normal case. Said beside "Failed", it reads as if the app were fine.
                    if authorityState != .current {
                        Label(authorityState.label, systemImage: authorityIcon)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(authorityColor)
                    }

                    receiptMetadata
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }

                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint(authorityHint)
    }

    @ViewBuilder
    private var receiptMetadata: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 5) {
                    branchIcon
                    Text(stepLabel)
                }
                updateAge
                    .padding(.leading, 18)
            }
        } else {
            HStack(spacing: 5) {
                branchIcon
                Text(stepLabel)
                Text("·")
                updateAge
            }
        }
    }

    private var branchIcon: some View {
        Image(systemName: "arrow.triangle.branch")
            .accessibilityHidden(true)
    }

    @ViewBuilder
    private var updateAge: some View {
        if let updatedAt = todayLedgerDate(from: job.updatedAt) {
            Text(updatedAt, style: .relative)
        } else {
            Text("Time unknown")
        }
    }

    private var identity: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(job.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.primary)
            Text(receiptIdentityLabel)
                .font(.caption2.monospacedDigit())
                .foregroundStyle(.secondary)
        }
    }

    private var receiptIdentityLabel: String {
        "\(job.operationKind.noun) · #\(job.id.prefix(8))"
    }

    private var stepLabel: String {
        guard let step = job.currentStep, !step.isEmpty else {
            return InstallJobSnapshotOrdering.isTerminal(job.status) ? "Finished" : "Not started yet"
        }
        return installStepLabel(step)
    }

    private var statusLabel: String {
        job.statusText
    }

    private var tone: TodayLedgerTone {
        installStatusTone(job.status, outcome: job.outcome)
    }

    private var icon: String {
        switch job.status {
        case "waiting_2fa": return "lock.shield.fill"
        case "failed": return "xmark.octagon.fill"
        case "completed": return job.outcome == "not_needed" ? "calendar.badge.checkmark" : "checkmark.circle.fill"
        case "queued", "running": return "terminal.fill"
        default: return "exclamationmark.triangle.fill"
        }
    }

    private var authorityIcon: String {
        switch authorityState {
        case .current: return "checkmark.shield.fill"
        case .checking: return "arrow.triangle.2.circlepath"
        case .commandSubmitting: return "arrow.up.circle.fill"
        case .commandAccepted: return "clock.badge.checkmark"
        case .commandOutcomeUnknown: return "questionmark.diamond.fill"
        case .lastKnown: return "clock.badge.exclamationmark"
        }
    }

    private var authorityColor: Color {
        switch authorityState {
        case .current: return .slSuccess
        case .checking: return .secondary
        case .commandSubmitting, .commandAccepted, .commandOutcomeUnknown, .lastKnown: return .slWarning
        }
    }

    private var authorityHint: String {
        switch authorityState {
        case .current:
            return "Opens this and checks it with your computer."
        case .checking:
            return "Opens this. The buttons work when your computer has answered."
        case .commandSubmitting:
            return "Opens this. Your last request is being sent, and is not sent twice."
        case .commandAccepted:
            return "Opens this. The buttons work again when this task changes."
        case .commandOutcomeUnknown:
            return "Opens this. Your last request may have reached your computer, so the buttons work again when this task changes."
        case .lastKnown:
            return "Opens this to look at. The buttons work again when it is refreshed."
        }
    }
}
