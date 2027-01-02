import SwiftUI

enum RootTab: Hashable {
    case today
    case search
    case installed
    case sources
    case settings
}

struct SidelinkAppRootView: View {
    @Environment(\.scenePhase) private var scenePhase

    @StateObject private var model = HelperViewModel()
    @StateObject private var permissions = PermissionCoordinator.shared
    @AppStorage("didCompleteOnboarding") private var didCompleteOnboarding = false
    @State private var selectedTab: RootTab = .today

    var body: some View {
        MainTabs(model: model, permissions: permissions, selectedTab: $selectedTab)
        .onOpenURL { incomingURL in
            guard let components = URLComponents(url: incomingURL, resolvingAgainstBaseURL: false) else {
                return
            }

            let normalizedScheme = (components.scheme ?? "").lowercased()
            let normalizedHost = (components.host ?? "").lowercased()
            guard normalizedScheme == "sidelink" && normalizedHost == "source" else {
                return
            }

            guard let rawSourceURL = components.queryItems?.first(where: { $0.name.lowercased() == "url" })?.value,
                  !rawSourceURL.isEmpty
            else {
                model.toastMessage = "This link holds no source"
                return
            }

            // Deep-link-delivered source URLs are attacker-influenced (any Safari
            // page can redirect into sidelink://source?url=…). Require https,
            // strip percent-encoded control characters, and reject private
            // network hosts so a tap in Safari can't silently import a manifest
            // from an LAN attacker's unsigned server.
            guard let sanitizedURL = sanitizeDeepLinkSourceURL(rawSourceURL) else {
                model.toastMessage = "SideLink does not add sources from this address. It has to begin with https:// and be on the public Internet."
                return
            }

            selectedTab = .sources
            model.askedSource = AskedSource(url: sanitizedURL)
        }
        .task {
            _ = model.reconcilePairingAuthority()
            await model.refreshAll()
            await permissions.refreshStatuses()
            // Only auto-request all permissions when onboarding is done.
            // During onboarding, the onboarding flow handles permission
            // requests step-by-step to avoid queuing multiple dialogs.
            if didCompleteOnboarding {
                await permissions.requestAllIfNeeded()
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                Task {
                    _ = model.reconcilePairingAuthority()
                    await model.refreshAllSilently()
                    await permissions.refreshStatuses()
                    if didCompleteOnboarding {
                        permissions.requestLocalNetworkIfNeeded(force: true)
                    }
                }
            }
        }
        .onDisappear {
            // Deterministically cancel long-lived tasks (install polling, SSE
            // reconnect timers) so the view model actually tears down instead
            // of leaving the @MainActor-isolated state for `deinit` to touch.
            model.invalidate()
        }
        .tint(.slAccent)
        .fullScreenCover(isPresented: Binding(
            get: { !didCompleteOnboarding },
            set: { value in didCompleteOnboarding = !value }
        )) {
            OnboardingView(model: model, permissions: permissions, completed: $didCompleteOnboarding)
                .keepsProblems(of: model)
        }
        .sheet(item: $model.askedSource) { asked in
            ImportSourceSheet(
                sourceURL: asked.url,
                isBeingAdded: asked.isBeingAdded,
                onCancel: { model.askedSource = nil },
                onImport: { Task { await model.addAskedSource(asked) } }
            )
        }
        .sheet(isPresented: Binding(
            get: { model.installConsolePresented },
            set: { presented in
                if presented {
                    model.openInstallConsole()
                } else {
                    model.handleInstallConsoleDismissAttempt()
                }
            }
        )) {
            InstallConsoleSheet(
                model: model
            )
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
            .interactiveDismissDisabled(model.installConsoleRequiresPersistentPresentation)
        }
        .alert("Message", isPresented: Binding(
            get: { model.toastMessage != nil },
            set: { _ in model.toastMessage = nil }
        )) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(model.toastMessage ?? "")
        }
    }
}

/// The five tabs, with what went wrong above whichever is open.
struct MainTabs: View {
    @ObservedObject var model: HelperViewModel
    @ObservedObject var permissions: PermissionCoordinator
    @Binding var selectedTab: RootTab

    var body: some View {
        VStack(spacing: 0) {
            // Today and Activity say themselves that they could not load.
            ProblemNote(text: model.errorMessage ?? (selectedTab == .today ? nil : model.loadProblem), close: model.closeProblem)
            tabs
        }
    }

    private var tabs: some View {
        TabView(selection: $selectedTab) {
            TodayTab(model: model, onNavigate: navigateFromToday)
                .tag(RootTab.today)
                .tabItem { Label("Today", systemImage: "sun.max.fill") }
            SearchTab(model: model)
                .tag(RootTab.search)
                .tabItem { Label("Search", systemImage: "magnifyingglass") }
            SourcesTab(model: model)
                .tag(RootTab.sources)
                .tabItem { Label("Sources", systemImage: "square.stack.3d.up") }
            InstalledTab(model: model)
                .tag(RootTab.installed)
                .tabItem { Label("Installed", systemImage: "checkmark.shield") }
                .badge(model.installedAttentionCount)
            SettingsTab(model: model, permissions: permissions)
                .tag(RootTab.settings)
                .tabItem { Label("Settings", systemImage: "gearshape") }
                .badge(model.settingsAttentionCount)
        }
    }

    private func navigateFromToday(_ target: DailyOperationsTargetDTO) {
        switch target.kind {
        case "installed_apps", "installed_app", "library":
            // The saved files and the import button are on this tab too.
            selectedTab = .installed
        case "accounts", "devices", "settings":
            selectedTab = .settings
        default:
            break
        }
    }
}

struct InstallConsoleSheet: View {
    @ObservedObject var model: HelperViewModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ZStack {
                SidelinkBackdrop(accent: .slAccent)
                    .ignoresSafeArea()

                ScrollView {
                    VStack(alignment: .leading, spacing: 20) {
                        heroCard

                        if let error = model.errorMessage {
                            issueCard(
                                title: isNotKnown ? "Not Known Yet" : "Before You Go On",
                                message: error,
                                tint: isNotKnown ? .slWarning : .slDanger,
                                systemImage: isNotKnown ? "questionmark.circle.fill" : "xmark.octagon.fill"
                            )
                        }

                        if let readiness = model.installReadinessMessage,
                           model.presentedInstallJob == nil,
                           !model.isLoading,
                           model.errorMessage == nil {
                            issueCard(title: "Before You Install", message: readiness, tint: .slWarning, systemImage: "info.circle.fill")
                        }

                        if model.isLoading && model.presentedInstallJob == nil {
                            preparingCard
                        }

                        if let job = model.presentedInstallJob {
                            InstallProgressView(
                                job: job,
                                logs: model.presentedInstallLogs,
                                twoFACode: $model.activeInstall2FACode,
                                onSubmitTwoFA: {
                                    Task { await model.submitActiveInstall2FA(renderedJob: job) }
                                },
                                isSubmitting: model.isLoading,
                                codeNews: model.installCodeNews,
                                commandDisabledReason: model.presentedActivityCommandDisabledReason,
                                showsVerboseLogs: false
                            )
                        } else if !model.isLoading && model.errorMessage == nil {
                            idleCard
                        }

                        if let reason = activityInspectOnlyReason,
                           model.presentedInstallJob?.status != "waiting_2fa" {
                            issueCard(
                                title: "You can only look at this now",
                                message: reason,
                                tint: .slWarning,
                                systemImage: "clock.badge.exclamationmark"
                            )
                        }

                        actionBar
                    }
                    .padding(.horizontal, 20)
                    .padding(.vertical, 20)
                }
            }
            .navigationTitle("\(operationKind.noun)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") {
                        model.requestInstallConsoleClose()
                    }
                }
            }
        }
    }

    private var heroCard: some View {
        VStack(alignment: .leading, spacing: 16) {
            SidelinkRow(alignment: .top) {
                VStack(alignment: .leading, spacing: 8) {
                    Text(model.installConsoleResolvedTitle)
                        .font(.system(size: 30, weight: .bold, design: .rounded))
                    AddressText(model.installConsoleResolvedSubtitle)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                // Or a long name loses its second line, although there is room for it.
                .fixedSize(horizontal: false, vertical: true)

                Spacer(minLength: 0)

                statusChip
            }

            VStack(alignment: .leading, spacing: 10) {
                Text("Progress")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                ProgressView(value: model.activeInstallProgressFraction)
                    .tint(.slAccent)
                if model.presentedInstallJob != nil {
                    InstallVerboseLogConsole(
                        logs: model.presentedInstallLogs,
                        state: model.presentedInstallJob.map { model.loadState(.taskLog(jobId: $0.id)) } ?? .loading,
                        maxHeight: 168,
                        retry: model.reloadPresentedLog
                    )
                }
            }
        }
        .liquidPanel()
    }

    private var preparingCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("Getting ready", systemImage: "hourglass.and.lock")
                .font(.headline)
            Text("Your computer gets the app file first, if it does not have it yet.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
            ProgressView()
                .tint(.slAccent)
        }
        .liquidPanel()
    }

    private var idleCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("Nothing is being installed", systemImage: "checkmark.circle")
                .font(.headline)
            Text("Start an install from Search or Sources, and you can follow it here.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .liquidPanel()
    }

    private var actionBar: some View {
        HStack(spacing: 10) {
            if let job = model.presentedInstallJob, job.eligibleCommands.contains("cancel") {
                Button(role: .destructive) {
                    Task { await model.cancelPresentedInstallJob(renderedJob: job) }
                } label: {
                    Label("Cancel", systemImage: "xmark.circle")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .disabled(model.isLoading || model.presentedActivityCommandDisabledReason != nil)
                .accessibilityHint(
                    model.presentedActivityCommandDisabledReason
                        ?? "Asks your computer to cancel this."
                )
            }

            if model.errorMessage != nil || model.presentedInstallJob?.status == "failed", model.installRetry != nil {
                Button {
                    Task { await model.retryLastInstall() }
                } label: {
                    Label("Retry Install", systemImage: "arrow.clockwise")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.sidelinkQuickAction)
                .disabled(model.isSendingInstall)
                .accessibilityHint("Tries the last install again.")
            }
        }
    }

    private var activityInspectOnlyReason: String? {
        model.presentedActivityCommandDisabledReason
            ?? (model.presentedInstallJob == nil ? nil : model.retryUnavailableReason)
    }

    private var statusChip: some View {
        Text(statusText)
            .font(.caption.weight(.semibold))
            .foregroundStyle(statusColor)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(statusColor.opacity(0.12), in: .badge)
    }

    private var operationKind: InstallOperationKind {
        model.presentedInstallJob?.operationKind ?? .install
    }

    /// It was sent and nobody knows whether it arrived, so it has not stopped.
    private var isNotKnown: Bool {
        model.presentedInstallJob == nil && model.errorMessage != nil && model.installRetry == .sameOrder
    }

    private var statusText: String {
        if let job = model.presentedInstallJob {
            return job.statusText
        }
        if model.isLoading {
            return "Getting ready"
        }
        if isNotKnown { return ActivityReceiptAuthorityState.commandOutcomeUnknown.label }
        if model.errorMessage != nil {
            return "Stopped"
        }
        return "Ready"
    }

    private var statusColor: Color {
        if let job = model.presentedInstallJob {
            return installStatusTone(job.status, outcome: job.outcome).color
        }
        if isNotKnown { return .slWarning }
        if model.errorMessage != nil {
            return .red
        }
        return .slAccent
    }

    private func issueCard(title: String, message: String, tint: Color, systemImage: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: systemImage)
                .font(.title3)
                .foregroundStyle(tint)
            VStack(alignment: .leading, spacing: 6) {
                Text(title)
                    .font(.headline)
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            Spacer()
        }
        .liquidPanel()
    }
}

/// Returns a validated https URL string or nil if the deep-link payload is
/// unsafe. Rejects non-https schemes, control-character injections, private
/// network hosts, and embedded credentials. Normalises the string by dropping
/// userinfo and re-serialising via URLComponents so downstream code can trust
/// the scheme+host parse.
private func sanitizeDeepLinkSourceURL(_ raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return nil }

    // Reject control characters that could hide the real destination in
    // the confirmation UI (e.g. bidi marks, NULs, backspace).
    for scalar in trimmed.unicodeScalars {
        let value = scalar.value
        if value < 0x20 || value == 0x7F || (0x200B...0x200F).contains(value) || (0x202A...0x202E).contains(value) || (0x2066...0x2069).contains(value) {
            return nil
        }
    }

    guard var components = URLComponents(string: trimmed) else { return nil }
    guard let scheme = components.scheme?.lowercased(), scheme == "https" else { return nil }
    guard let host = components.host, !host.isEmpty else { return nil }
    if components.user != nil || components.password != nil { return nil }

    // Block common private / loopback address literals. Name resolution to a
    // private IP is still caught server-side by the SSRF guard.
    let lowerHost = host.lowercased()
    if lowerHost == "localhost" || lowerHost.hasSuffix(".local") || lowerHost == "::1" || lowerHost.hasPrefix("127.") {
        return nil
    }
    let octets = lowerHost.split(separator: ".").compactMap { UInt8($0) }
    if octets.count == 4 {
        let a = octets[0], b = octets[1]
        if a == 10 { return nil }
        if a == 192 && b == 168 { return nil }
        if a == 172 && (16...31).contains(b) { return nil }
        if a == 169 && b == 254 { return nil }
    }

    components.user = nil
    components.password = nil
    components.fragment = nil
    return components.url?.absoluteString
}

struct ImportSourceSheet: View {
    let sourceURL: String
    let isBeingAdded: Bool
    let onCancel: () -> Void
    let onImport: () -> Void

    private var originDisplay: String {
        if let parsed = URL(string: sourceURL), let host = parsed.host {
            if let port = parsed.port {
                return "\(parsed.scheme ?? "https")://\(host):\(port)"
            }
            return "\(parsed.scheme ?? "https")://\(host)"
        }
        return sourceURL
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("Add the source from")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    Text(originDisplay)
                        .font(.title3.weight(.bold))
                        .textSelection(.enabled)
                    Text(sourceURL)
                        .font(.footnote.monospaced())
                        .textSelection(.enabled)
                        .foregroundStyle(.secondary)
                } header: {
                    Text("Add this source?")
                        .foregroundStyle(Color.slMuted)
                } footer: {
                    Text("It came with a link you opened. Add it only if you trust this site.")
                        .font(.caption)
                        .foregroundStyle(Color.slMuted)
                }

                Section {
                    Button {
                        onImport()
                    } label: {
                        if isBeingAdded {
                            ProgressView()
                                .accessibilityLabel("Adding")
                                .frame(maxWidth: .infinity)
                        } else {
                            Label("Add Source", systemImage: "square.and.arrow.down")
                                .frame(maxWidth: .infinity)
                        }
                    }
                    .sidelinkProminentButton()
                    .disabled(isBeingAdded)
                }
            }
            .navigationTitle("Add Source")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { onCancel() }
                }
            }
        }
        .presentationDetents([.medium])
    }
}
