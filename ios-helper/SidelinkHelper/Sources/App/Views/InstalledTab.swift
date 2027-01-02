import SwiftUI
import UniformTypeIdentifiers

struct InstalledTab: View {
    @ObservedObject var model: HelperViewModel
    @ScaledMetric(relativeTo: .caption) private var helpIconSize: CGFloat = 24
    @State private var deleteConfirmation: DestructiveConfirmation?
    @State private var showImportOptions = false
    @State private var showImportURLSheet = false
    @State private var showFileImporter = false
    @State private var isRefreshingSurface = false
    @State private var isRefreshingAllInstalls = false
    @State private var appleSheetMode: AppleAccountSheetMode?
    @State private var importTask: Task<Void, Never>?
    @State private var importedFile: IpaArtifactDTO?
    @State private var showsImportedFile = false

    /// On every device, because Renew All renews them all. Those on the device for new installs come first.
    private var apps: [InstalledAppDTO] {
        let isChosen = { (app: InstalledAppDTO) in app.deviceUdid == model.selectedDeviceUdid }
        return model.installedApps.filter(isChosen) + model.installedApps.filter { !isChosen($0) }
    }

    private var activeApps: [InstalledAppDTO] {
        apps.filter(\.isActive)
    }

    private var deactivatedApps: [InstalledAppDTO] {
        apps.filter { !$0.isActive }
    }

    private var appsState: LoadState { model.loadState(.apps) }
    private var filesState: LoadState { model.loadState(.files) }

    /// App IDs no app on a phone needs. Nil when an older computer does not say.
    private var unusedAppIds: Int? {
        model.appIds.contains { $0.inUse == nil } ? nil : model.appIds.filter { $0.inUse == false }.count
    }

    var body: some View {
        NavigationStack {
            ZStack {
                SidelinkBackdrop(accent: .slAccent)
                    .ignoresSafeArea()

                ScrollView {
                    installedContent
                        .padding(.vertical, 20)
                }
                .overlay {
                    if isRefreshingSurface || isRefreshingAllInstalls {
                        VStack(spacing: 10) {
                            ProgressView()
                                .controlSize(.large)
                            Text(isRefreshingAllInstalls ? "Asking your computer to renew all apps..." : "Refreshing...")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(.ultraThinMaterial)
                        .allowsHitTesting(false)
                    }
                }
            }
            .refreshable {
                await refreshInstalledSurface()
            }
            .task {
                await refreshInstalledSurface()
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Text("Installed")
                        .font(.headline.weight(.semibold))
                }
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        Task { await refreshInstalledSurface() }
                    } label: {
                        if isRefreshingSurface {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                    .disabled(isRefreshingSurface)
                }
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        showImportOptions = true
                    } label: {
                        Image(systemName: "plus")
                    }
                }
            }
            .onChange(of: model.selectedDeviceUdid) { _, _ in
                Task { await refreshInstalledSurface() }
            }
            .alert(
                deleteConfirmation?.title ?? "Confirm",
                isPresented: Binding(
                    get: { deleteConfirmation != nil },
                    set: { if !$0 { deleteConfirmation = nil } }
                )
            ) {
                Button(deleteConfirmation?.buttonLabel ?? "Remove", role: .destructive) {
                    deleteConfirmation?.action()
                    deleteConfirmation = nil
                }
                Button("Cancel", role: .cancel) { deleteConfirmation = nil }
            } message: {
                Text(deleteConfirmation?.message ?? "")
            }
            .confirmationDialog("Import an App File", isPresented: $showImportOptions, titleVisibility: .visible) {
                Button("Import from a Link") {
                    showImportURLSheet = true
                }
                Button("Choose in Files") {
                    showFileImporter = true
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Its page opens, and you can install it there.")
            }
            .sheet(isPresented: $showImportURLSheet, onDismiss: { showsImportedFile = importedFile != nil }) {
                InstalledImportURLSheet(model: model) { importedFile = $0 }
                    .keepsProblems(of: model)
            }
            .sheet(item: $appleSheetMode) { mode in
                AppleAccountSheet(model: model, mode: mode)
                    .keepsProblems(of: model)
            }
            .navigationDestination(isPresented: $showsImportedFile) {
                if let importedFile {
                    AppDetailView(model: model, ipa: importedFile)
                }
            }
            .onChange(of: showsImportedFile) { _, isShown in
                if !isShown { importedFile = nil }
            }
            .fileImporter(
                isPresented: $showFileImporter,
                allowedContentTypes: [UTType(filenameExtension: "ipa") ?? .data],
                allowsMultipleSelection: false
            ) { result in
                handleImportSelection(result)
            }
        }
    }

    private var installedContent: some View {
        VStack(spacing: 24) {
            if let importTask {
                SendingAppFile { importTask.cancel() }
                    .padding(.horizontal, 20)
            }
            needsOwnerCard
            installedHero
            developerTrustBanner
            doesNotOpenSection
            installedControlStrip

            if !model.appIdUsage.isEmpty {
                quotaBoard
            }

            if let limits = model.config?.freeAccountLimits, let apps = model.freeAppsOnSelectedDevice {
                signingLimitsCard(limits, used: apps.used)
            }

            installedSections
            librarySection
        }
    }

    /// Today sends people here to review an app, so what to do comes first.
    @ViewBuilder
    private var needsOwnerCard: some View {
        let stopped = activeApps.filter { model.stop(of: $0) != nil }
        if !stopped.isEmpty {
            VStack(alignment: .leading, spacing: 14) {
                Label(
                    stopped.count == 1 ? "1 app needs you" : "\(stopped.count) apps need you",
                    systemImage: "exclamationmark.triangle.fill"
                )
                .font(.headline)
                .foregroundStyle(Color.slWarning)

                let steps = RenewalStop.allCases.flatMap { stop in stopped.filter { model.stop(of: $0) == stop }.compactMap(model.whatToDo) }
                ForEach(steps.reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }, id: \.self) { step in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(stopped.filter { model.whatToDo($0) == step }.map(nameAndPlace).formatted(.list(type: .and)))
                            .font(.subheadline.weight(.semibold))
                        Text(step)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .accessibilityElement(children: .combine)
                }

                // One that has to be installed again cannot be renewed after that either.
                let waiting = stopped.filter { model.stop(of: $0) != .installAgain }.count
                if waiting > 0 {
                    Text("SideLink cannot renew \(waiting == 1 ? "it" : "them") until then.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .liquidPanel()
            .padding(.horizontal, 20)
        }
    }

    @ViewBuilder
    private var doesNotOpenSection: some View {
        if !activeApps.isEmpty {
            DisclosureGroup {
                VStack(alignment: .leading, spacing: 12) {
                    helpRow(
                        icon: "network",
                        color: .orange,
                        title: "Check the Internet Connection",
                        detail: "Your device has to be online while you trust an app for the first time."
                    )
                    helpRow(
                        icon: "calendar",
                        color: .blue,
                        title: "Look at the Date",
                        detail: "An expired app does not open. Its card below says when it expires. Renew it, then it opens again."
                    )
                    helpRow(
                        icon: "checkmark.seal",
                        color: .green,
                        title: "Look at the Certificate",
                        detail: "In Settings here, open Certificates. If yours has ended, go to Apple Account in SideLink on your computer, replace it there, then renew your apps."
                    )
                }
                .padding(.top, 8)
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: "exclamationmark.shield")
                        .font(.body.weight(.medium))
                        .foregroundStyle(.orange)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("It Still Does Not Open?")
                            .font(.subheadline.weight(.semibold))
                        Text("What else to look at, also with \"Unable to Verify App\"")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .multilineTextAlignment(.leading)
                }
            }
            // The title takes this colour too.
            .tint(Color.primary)
            .padding(16)
            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 16))
            .padding(.horizontal, 20)
        }
    }

    private func helpRow(icon: String, color: Color, title: String, detail: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: icon)
                .font(.caption.weight(.semibold))
                .foregroundStyle(color)
                .frame(width: helpIconSize, height: helpIconSize)
                .background(color.opacity(0.12), in: RoundedRectangle(cornerRadius: 6))
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.caption.weight(.semibold))
                Text(detail)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder
    private var installedSections: some View {
        LoadedList(state: appsState, isEmpty: apps.isEmpty, retry: refreshInstalledSurface) {
            if appsState.problem == nil, let problem = model.loadState(.renewals).problem {
                MayBeOutOfDate(text: "SideLink could not check when your apps are renewed, so that may be out of date. \(problem)", retry: refreshInstalledSurface)
            }
            appSections
        } empty: {
            VStack(spacing: 16) {
                ZStack {
                    Circle()
                        .fill(.secondary.opacity(0.08))
                        .frame(width: 120, height: 120)
                    Image(systemName: "checkmark.shield.fill")
                        .font(.system(size: 48))
                        .foregroundStyle(.secondary.opacity(0.4))
                }
                Text("No Installed Apps")
                    .font(.title3.bold())
                    .foregroundStyle(.secondary)
                Text("Add an app file with the plus button, or install one from Search or Sources.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 40)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 40)
        }
        .padding(.horizontal, 20)

        if !model.unmanagedInstalledApps.isEmpty || model.loadState(.otherApps).problem != nil {
            VStack(alignment: .leading, spacing: 12) {
                SidelinkSectionIntro(eyebrow: "On \(model.deviceName(model.selectedDeviceUdid))", title: "Not from SideLink", subtitle: "SideLink does not renew these.")
                    .padding(.horizontal, 20)

                LoadedList(state: model.loadState(.otherApps), isEmpty: model.unmanagedInstalledApps.isEmpty, retry: refreshInstalledSurface) {
                    EmptyView()
                } empty: {
                    EmptyView()
                }
                .padding(.horizontal, 20)

                LazyVStack(spacing: 10) {
                    ForEach(model.unmanagedInstalledApps) { app in
                        HStack(spacing: 12) {
                            Image(systemName: "iphone.rear.camera")
                                .foregroundStyle(Color.slWarning)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(app.name)
                                    .font(.subheadline.bold())
                                Text(app.bundleId)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                            PillBadge(text: "Not renewed", color: .slWarning, small: true)
                        }
                        .padding(16)
                        .liquidPanel()
                        .padding(.horizontal, 20)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var appSections: some View {
        if !activeApps.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
                SidelinkSectionIntro(eyebrow: "Installed", title: "Active Apps", subtitle: "SideLink installed these and renews them where it can.")

                LazyVStack(spacing: 12) {
                    ForEach(activeApps) { install in
                        installedAppCard(install)
                    }
                }
            }
        }

        if !deactivatedApps.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
                SidelinkSectionIntro(eyebrow: "Deactivated", title: "Not on a Device", subtitle: "SideLink kept their install settings, so you can put them back, but not the data that was in them.")

                LazyVStack(spacing: 12) {
                    ForEach(deactivatedApps) { install in
                        installedAppCard(install)
                    }
                }
            }
        }
    }

    private var librarySection: some View {
        VStack(alignment: .leading, spacing: 12) {
            SidelinkSectionIntro(eyebrow: "Library", title: "Ready to Install", subtitle: "Your app files, saved on your computer.")
                .padding(.horizontal, 20)

            LoadedList(state: filesState, isEmpty: model.ipas.isEmpty, retry: refreshInstalledSurface) {
                LazyVStack(spacing: 0) {
                    ForEach(model.ipas) { ipa in
                        NavigationLink {
                            AppDetailView(model: model, ipa: ipa)
                        } label: {
                            libraryRow(ipa)
                        }
                        .buttonStyle(.plain)
                    }
                }
            } empty: {
                Text("Add an app file with the plus button.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 20)
        }
    }

    private var installedHero: some View {
        VStack(alignment: .leading, spacing: 18) {
            SidelinkSectionIntro(eyebrow: "Installed", title: "Your Apps", subtitle: "When each one expires, and your app files.")

            SidelinkTileRow {
                SidelinkStatusTile(label: "Active", value: appsState.number(activeApps.count), detail: "Installed apps", tint: .slAccent)
                SidelinkStatusTile(label: "Library", value: filesState.number(model.ipas.count), detail: "App files", tint: .slAccent2)
                if let unusedAppIds {
                    SidelinkStatusTile(label: "Unused", value: model.loadState(.appIds).number(unusedAppIds), detail: "App IDs", tint: .slWarning)
                }
            }
        }
        .liquidPanel()
        .padding(.horizontal, 20)
    }

    var quotaBoard: some View {
        VStack(alignment: .leading, spacing: 14) {
            SidelinkSectionIntro(eyebrow: "Apple Account", title: "App IDs", subtitle: "Each app and each extension needs one, and a free Apple Account can only make a few each week.")
                .padding(.horizontal, 20)

            CheckAppIDsWithAppleButton(model: model)
                .buttonStyle(.bordered)
                .controlSize(.small)
                .padding(.horizontal, 20)

            if let problem = model.loadState(.appIds).problem {
                MayBeOutOfDate(text: "This may be out of date. \(problem)", retry: model.loadAppIds)
                    .padding(.horizontal, 20)
            }

            VStack(spacing: 12) {
                ForEach(model.appIdUsage) { usage in
                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            VStack(alignment: .leading, spacing: 4) {
                                AddressText(usage.appleId)
                                    .font(.subheadline.bold())
                                Text(usage.teamId)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            PillBadge(text: "\(appIdConsumers(for: usage.accountId).count) IDs", color: .slAccent2, small: true)
                        }

                        quotaMeter(label: "Made by SideLink in the last 7 days", used: usage.weeklyCreated, limit: usage.weeklyLimit)

                        VStack(spacing: 8) {
                            ForEach(appIdConsumers(for: usage.accountId)) { consumer in
                                HStack(alignment: .top, spacing: 12) {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(consumer.name)
                                            .font(.caption.weight(.semibold))
                                        Text(consumer.originalBundleId)
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                        if let app = consumer.usedBy {
                                            Text("Used by \(app)")
                                                .font(.caption2)
                                                .foregroundStyle(.secondary)
                                        }
                                    }
                                    Spacer()
                                    if consumer.inUse == false {
                                        PillBadge(text: "Unused", color: .slWarning, small: true)
                                    }
                                }
                                .padding(12)
                                .background((Color.white.opacity(0.05)), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                            }
                        }
                    }
                    .liquidPanel()
                    .padding(.horizontal, 20)
                }
            }
        }
    }

    private func signingLimitsCard(_ limits: HelperConfigDTO.FreeAccountLimitsDTO, used: Int) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 20) {
                SlotGaugeRing(
                    used: used,
                    total: limits.maxActiveApps,
                    size: 72
                )
                .accessibilityLabel("Apps on \(model.signingDeviceDisplayName)")

                VStack(alignment: .leading, spacing: 4) {
                    Text("Room on the Device")
                        .font(.headline)
                    Text("\(used) of \(limits.maxActiveApps) apps on \(model.signingDeviceDisplayName)")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    if used >= limits.maxActiveApps {
                        PillBadge(text: "Apple may refuse more", color: .slWarning, small: true)
                    }
                }
                Spacer()
            }

            VStack(alignment: .leading, spacing: 8) {
                Text("Apps installed with a free Apple Account last \(limits.certValidityDays) days, then they need a renewal.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .liquidPanel()
        .padding(.horizontal, 20)
    }

    @ViewBuilder
    private var developerTrustBanner: some View {
        if !activeApps.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Label("If an App Does Not Open", systemImage: "person.badge.shield.checkmark")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.orange)
                Text("The first time, your device may ask you to verify the app. Open **Settings → General → VPN & Device Management**, choose your Apple Account and tap **Trust**. You do this once for each certificate.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .padding(.horizontal, 20)
        }
    }

    private var installedControlStrip: some View {
        SidelinkRow(spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                if let condition = mostUrgentCondition {
                    PillBadge(text: condition.text, color: condition.color, small: true)
                }
                Text(controlStripTitle)
                    .font(.subheadline.weight(.semibold))
                Text(controlStripSubtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Spacer(minLength: 12)

            Button {
                Task { await refreshAllInstalledApps() }
            } label: {
                HStack(spacing: 8) {
                    if isRefreshingAllInstalls {
                        ProgressView()
                            .controlSize(.small)
                    } else {
                        Image(systemName: "arrow.triangle.2.circlepath")
                    }
                    Text(isRefreshingAllInstalls ? "Asking" : "Renew All")
                        .font(.caption.weight(.semibold))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(!model.isPaired || !activeApps.contains { model.stop(of: $0) == nil } || isRefreshingAllInstalls)
        }
        .liquidPanel()
        .padding(.horizontal, 20)
    }

    private func handleImportSelection(_ result: Result<[URL], Error>) {
        switch result {
        case .success(let urls):
            guard let url = urls.first, importTask == nil else { return }
            importTask = Task {
                let didAccess = url.startAccessingSecurityScopedResource()
                // iOS would stop a long upload when the screen goes dark.
                UIApplication.shared.isIdleTimerDisabled = true
                importedFile = await model.importFile(at: url)
                UIApplication.shared.isIdleTimerDisabled = false
                if didAccess {
                    url.stopAccessingSecurityScopedResource()
                }
                importTask = nil
                showsImportedFile = importedFile != nil
            }
        case .failure(let error):
            model.errorMessage = error.localizedDescription
        }
    }

    @MainActor
    private func refreshInstalledSurface() async {
        guard !isRefreshingSurface else { return }
        isRefreshingSurface = true
        defer { isRefreshingSurface = false }
        await model.refreshAll()
    }

    @MainActor
    private func refreshAllInstalledApps() async {
        guard !isRefreshingAllInstalls else { return }
        isRefreshingAllInstalls = true
        defer { isRefreshingAllInstalls = false }
        await model.refreshAllApps()
    }

    private var controlStripTitle: String {
        if isRefreshingAllInstalls {
            return "Asking your computer to renew your apps"
        }
        if isRefreshingSurface {
            return "Updating this list"
        }
        if activeApps.isEmpty, appsState == .loaded {
            return "No Active Apps"
        }
        return "Renew Your Apps"
    }

    private var controlStripSubtitle: String {
        if isRefreshingAllInstalls {
            return "This takes a moment."
        }
        if isRefreshingSurface {
            return "SideLink asks your computer how your apps are."
        }
        if activeApps.isEmpty {
            return appsState == .loaded
                ? "Add an app file with the plus button, or install one from Search or Sources."
                : "SideLink does not know your apps yet."
        }
        if !activeApps.contains(where: { model.stop(of: $0) == nil }) {
            return "These apps need you first. The top of this screen says what to do."
        }
        if model.automaticRenewal == false {
            return "Automatic renewal is off. Renew All renews the apps that are due. Pull down to update this list."
        }
        return "Your computer renews apps by itself when they are due. Renew All starts that now. Pull down to update this list."
    }

    // MARK: - App Card with Expiry Progress
    func installedAppCard(_ install: InstalledAppDTO) -> some View {
        let stop = stopToEndNow(install)
        let hasMainButton = stop == nil || (stop == .signIn && model.account(of: install)?.signInWay != .onComputer)
        let doneOnComputer = hasMainButton || stop == .installAgain ? nil : model.whatToDo(install)
        // What to do on the computer stands where the button would be, and only there.
        let words = doneOnComputer == nil ? install.renewalWords(model.renewalState(of: install)) : nil
        return VStack(alignment: .leading, spacing: 10) {
            SidelinkRow(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(install.appName ?? install.originalBundleId)
                        .font(.headline)
                    if let version = install.versionText {
                        Text(version)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 6) {
                    if install.mayNotOpen {
                        statusBadge("May not open", icon: "xmark.seal", color: .slDanger)
                    } else {
                        healthBadge(for: install.expiresAt)
                    }
                    if isExpired(install.expiresAt) {
                        PillBadge(text: "Expired", color: .slDanger, small: true)
                    }
                    if !install.isActive {
                        PillBadge(text: "Deactivated", color: .slWarning, small: true)
                    }
                }
            }

            Text(install.bundleId)
                .font(.caption)
                .foregroundStyle(.secondary)

            if model.hasSeveralDevices {
                Label(install.isActive ? model.deviceName(install.deviceUdid) : "Was on \(model.deviceName(install.deviceUdid))", systemImage: "iphone")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            // Without its certificate no day count is true, so the card says what happens next.
            if install.mayNotOpen {
                Text(["The certificate it was signed with has ended.", words].compactMap { $0 }.joined(separator: " "))
                    .fixedSize(horizontal: false, vertical: true)
                    .font(.subheadline)
                    .foregroundStyle(Color.slDanger)
            } else {
                VStack(alignment: .leading, spacing: 4) {
                    LinearGaugeBar(fraction: expiryFraction(for: install.expiresAt), height: 6)

                    HStack(spacing: 4) {
                        Image(systemName: "clock")
                            .font(.caption2)
                        Text(countdownText(for: install.expiresAt))
                            .font(.caption)
                    }
                    .foregroundStyle(healthColor(for: install.expiresAt))
                }
            }

            if install.lastRefreshAt != nil || install.renewalsText != nil {
                HStack(spacing: 16) {
                    if let lastRefresh = install.lastRefreshAt {
                        Label(relativeDate(lastRefresh), systemImage: "arrow.clockwise")
                    }
                    if let renewals = install.renewalsText {
                        Text(renewals)
                    }
                }
                .font(.caption2)
                .foregroundStyle(.secondary)
            }

            if let refreshState = model.autoRefreshStates.state(of: install) {
                let condition = RenewalCondition(refreshState, stop: install.renewalStop, automaticRenewal: model.automaticRenewal)
                let isOff = (refreshState.automaticRenewal ?? model.automaticRenewal) == false
                SidelinkTileRow {
                    SidelinkStatusTile(
                        label: "Renewal",
                        value: condition == .failed && isOff ? RenewalCondition.byHand.schedule : condition.schedule,
                        detail: condition == .failed ? refreshState.lastError : condition.text,
                        tint: condition.color
                    )
                    if !install.mayNotOpen {
                        SidelinkStatusTile(
                            label: "Expires",
                            value: refreshState.isExpired ? "Expired" : countdownText(for: refreshState.expiresAt),
                            detail: refreshState.lastRefreshAt.map(relativeDate) ?? "Not renewed yet",
                            tint: healthColor(for: refreshState.expiresAt)
                        )
                    }
                }
            }

            // With an ended certificate they stand further up.
            if !install.mayNotOpen, let words {
                Text(words)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            if let doneOnComputer {
                Label {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Do This on Your Computer")
                            .font(.subheadline.weight(.semibold))
                        Text(doneOnComputer)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                } icon: {
                    Image(systemName: "desktopcomputer")
                        .foregroundStyle(Color.slWarning)
                }
                .labelStyle(.sidelinkMessage)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityElement(children: .combine)
                .sidelinkInsetPanel()
            }

            // The longest line that fits. At large text sizes the buttons stand under each other.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    mainAction(for: install)
                    // Without a main button these two fill the line, as on every other card.
                    otherActions(for: install, in: hasMainButton ? .line : .pair)
                }
                VStack(spacing: 10) {
                    mainAction(for: install)
                    HStack(spacing: 12) {
                        otherActions(for: install, in: .pair)
                    }
                }
                VStack(spacing: 10) {
                    mainAction(for: install)
                    otherActions(for: install, in: .stack)
                }
            }
        }
        .liquidPanel()
    }

    @ViewBuilder
    private func mainAction(for install: InstalledAppDTO) -> some View {
        switch stopToEndNow(install) {
        case .signIn where model.account(of: install)?.signInWay != .onComputer:
            mainButton("Sign In Again", systemImage: "person.badge.key") {
                Task {
                    guard await model.stillNeedsSignIn(install) else { return }
                    appleSheetMode = model.account(of: install).map { .signIn(to: $0, pending: model.appleCode(for: $0.appleId)) } ?? .reauth(accountId: install.accountId, opensCode: false)
                }
            }
        case .some:
            // Nothing here can end it, and the card says above where it is done.
            EmptyView()
        case nil where install.isActive:
            mainButton("Renew", systemImage: "arrow.triangle.2.circlepath") {
                Task { await model.triggerRefresh(installId: install.id) }
            }
            .disabled(install.renewalStop != nil)
        case nil:
            mainButton("Reactivate", systemImage: "bolt.badge.a") {
                Task { await model.reactivateInstalledApp(install.id) }
            }
        }
    }

    private func mainButton(_ title: String, systemImage: String, action: @escaping () -> Void) -> some View {
        Button {
            SidelinkHaptics.impact()
            action()
        } label: {
            Label(title, systemImage: systemImage)
                .font(.caption.bold())
                .frame(maxWidth: .infinity)
        }
        .sidelinkProminentButton()
        .controlSize(.small)
    }

    private enum ActionLayout {
        case line, pair, stack
    }

    @ViewBuilder
    private func otherActions(for install: InstalledAppDTO, in layout: ActionLayout) -> some View {
        if install.isActive {
            Button {
                SidelinkHaptics.impact(.light)
                deleteConfirmation = DestructiveConfirmation(
                    title: "Deactivate App",
                    message: install.deactivationQuestion(on: model.deviceName(install.deviceUdid)),
                    buttonLabel: "Deactivate"
                ) {
                    Task { await model.deactivateInstalledApp(install.id) }
                }
            } label: {
                Label("Deactivate", systemImage: "pause.circle")
                    .font(.caption.bold())
                    .fixedSize(horizontal: layout != .stack, vertical: false)
                    .frame(maxWidth: layout == .line ? nil : .infinity)
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }

        Button(role: .destructive) {
            SidelinkHaptics.impact(.light)
            deleteConfirmation = DestructiveConfirmation(
                title: "Stop Tracking App",
                message: install.stopTrackingQuestion(on: model.deviceName(install.deviceUdid)),
                buttonLabel: "Stop Tracking"
            ) {
                Task { await model.deleteInstalledApp(install.id) }
            }
        } label: {
            Label("Stop Tracking", systemImage: "trash")
                .font(.caption.bold())
                .fixedSize(horizontal: layout != .stack, vertical: false)
                .frame(maxWidth: layout == .line ? nil : .infinity)
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
    }

    private var mostUrgentCondition: RenewalCondition? {
        activeApps.compactMap { app in
            model.autoRefreshStates.state(of: app).map { RenewalCondition($0, stop: app.renewalStop, automaticRenewal: model.automaticRenewal) }
        }.max { $0.rawValue < $1.rawValue }
    }

    // MARK: - Helpers
    private func isExpired(_ iso: String) -> Bool {
        guard let expires = SidelinkDateFormatting.parse(iso) else { return false }
        return expires.timeIntervalSinceNow <= 0
    }

    private func expiryFraction(for iso: String) -> Double {
        guard let expires = SidelinkDateFormatting.parse(iso) else { return 0 }
        let totalDays: Double = 7
        let remaining = expires.timeIntervalSinceNow / 86_400
        if remaining <= 0 { return 1.0 }
        return max(0, 1.0 - (remaining / totalDays))
    }

    /// Nothing to do for its owner while the computer is at work on it. One that has to be installed again stays so.
    private func stopToEndNow(_ install: InstalledAppDTO) -> RenewalStop? {
        if install.renewalStop == .installAgain { return .installAgain }
        return model.autoRefreshStates.state(of: install)?.refreshInProgress == true ? nil : model.stop(of: install)
    }

    private func nameAndPlace(_ install: InstalledAppDTO) -> String {
        let name = install.appName ?? install.originalBundleId
        return model.hasSeveralDevices ? "\(name) on \(model.deviceName(install.deviceUdid))" : name
    }

    private func healthBadge(for iso: String) -> some View {
        statusBadge(healthLabel(for: iso), icon: healthIcon(for: iso), color: healthColor(for: iso))
    }

    private func statusBadge(_ label: String, icon: String, color: Color) -> some View {
        Label(label.uppercased(), systemImage: icon)
            .font(.caption2.bold())
            .foregroundStyle(color)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(color.opacity(0.12), in: .badge)
    }

    private func countdownText(for iso: String) -> String {
        guard let expires = SidelinkDateFormatting.parse(iso) else {
            return "Unknown"
        }
        let remaining = expires.timeIntervalSinceNow
        if remaining <= 0 {
            return "Expired"
        }
        let totalHours = Int(remaining / 3600)
        let days = totalHours / 24
        let hours = totalHours % 24
        if days > 0 {
            return "Expires in \(days)d \(hours)h"
        }
        let minutes = max(1, Int(remaining / 60))
        if totalHours > 0 {
            return "Expires in \(totalHours)h \(minutes % 60)m"
        }
        return "Expires in \(minutes)m"
    }

    private func healthLabel(for iso: String) -> String {
        guard let expires = SidelinkDateFormatting.parse(iso) else { return "unknown" }
        let remainingDays = expires.timeIntervalSinceNow / 86_400
        if remainingDays <= 0 { return "expired" }
        if remainingDays < 1 { return "critical" }
        if expires.timeIntervalSinceNow <= model.renewalWindow { return "expiring" }
        return "healthy"
    }

    private func healthIcon(for iso: String) -> String {
        switch healthLabel(for: iso) {
        case "healthy": return "checkmark.seal.fill"
        case "expiring": return "exclamationmark.triangle"
        case "critical": return "flame.fill"
        default: return "xmark.seal"
        }
    }

    private func healthColor(for iso: String) -> Color {
        switch healthLabel(for: iso) {
        case "healthy": return .slSuccess
        case "expiring": return .slWarning
        case "critical": return .slDanger
        default: return .slMuted
        }
    }

    private func relativeDate(_ iso: String) -> String {
        SidelinkDateFormatting.relativeDate(iso)
    }

    private func appIdConsumers(for accountId: String) -> [HelperAppIdDTO] {
        model.appIds
            .filter { $0.accountId == accountId }
            .sorted { $0.createdAt > $1.createdAt }
    }

    private func quotaMeter(label: String, used: Int, limit: Int?) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(label)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                Text(limit.map { "\(used) / \($0)" } ?? "\(used)")
                    .font(.caption.bold().monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            if let limit {
                LinearGaugeBar(
                    fraction: min(1, Double(used) / Double(max(limit, 1))),
                    height: 6
                )
            }
        }
    }

    private func libraryRow(_ ipa: IpaArtifactDTO) -> some View {
        HStack(spacing: 12) {
            SidelinkRow {
                HStack(spacing: 12) {
                    if let uiImage = SidelinkImageDecoder.decodeBoundedBase64(ipa.iconData) {
                        Image(uiImage: uiImage)
                            .resizable()
                            .appIconStyle(size: 44)
                    } else {
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(.secondary.opacity(0.12))
                            .frame(width: 44, height: 44)
                            .overlay {
                                Image(systemName: "app.fill")
                                    .foregroundStyle(.secondary)
                            }
                    }

                    VStack(alignment: .leading, spacing: 3) {
                        Text(ipa.bundleName)
                            .font(.subheadline.bold())
                        Text("\(ipa.bundleId) · v\(ipa.bundleShortVersion)")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }

                Spacer()

                if model.isOnSelectedDevice(bundleId: ipa.bundleId) {
                    PillBadge(text: "Installed", color: .slSuccess, small: true)
                }
            }

            Image(systemName: "chevron.right")
                .font(.caption)
                .foregroundStyle(.secondary.opacity(0.5))
        }
        .padding(.vertical, 10)
    }
}

/// While a file goes to the computer. Everything else can be used meanwhile.
struct SendingAppFile: View {
    let cancel: () -> Void

    var body: some View {
        SidelinkRow {
            HStack(spacing: 12) {
                ProgressView()
                VStack(alignment: .leading, spacing: 3) {
                    Text("Sending the App File")
                        .font(.subheadline.weight(.semibold))
                    Text("Keep SideLink open until your computer has it.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .accessibilityElement(children: .combine)

            Spacer(minLength: 0)

            Button("Cancel", role: .cancel, action: cancel)
                .buttonStyle(.bordered)
        }
        .liquidPanel()
    }
}

/// What automatic renewal is doing for an app, least urgent first.
enum RenewalCondition: Int {
    case healthy
    case byHand
    case due
    case expired
    case running
    case failed
    case needsOwner

    /// `automaticRenewal` is what the phone knows of the setting. An older computer does not say it for each app.
    init(_ state: AutoRefreshStateDTO, stop: RenewalStop?, automaticRenewal: Bool? = nil) {
        if stop ?? state.stop != nil, !state.refreshInProgress {
            self = .needsOwner
        } else if state.lastError?.isEmpty == false {
            self = .failed
        } else if state.refreshInProgress {
            self = .running
        } else if state.isExpired {
            self = .expired
        } else {
            self = state.isDue ?? state.needsRefresh ? .due : (state.automaticRenewal ?? automaticRenewal) == false ? .byHand : .healthy
        }
    }

    var text: String {
        switch self {
        case .healthy: return "By itself, when due"
        case .byHand: return "Automatic renewal is off"
        case .due: return "Due for renewal"
        case .expired: return "Expired"
        case .running: return "In progress"
        case .failed: return "The last one failed"
        case .needsOwner: return "Needs you"
        }
    }

    var schedule: String {
        switch self {
        case .healthy, .failed: return "Scheduled"
        case .byHand: return "By hand"
        case .due, .expired: return "Due"
        case .running: return "In progress"
        case .needsOwner: return "Stopped"
        }
    }

    var color: Color {
        switch self {
        case .healthy: return .slSuccess
        case .byHand: return .slMuted
        case .due, .expired, .needsOwner: return .slWarning
        case .running: return .slAccent2
        case .failed: return .slDanger
        }
    }
}

struct InstalledImportURLSheet: View {
    @ObservedObject var model: HelperViewModel
    let onImported: (IpaArtifactDTO) -> Void
    @State private var importTask: Task<Void, Never>?
    /// The app of the link before, when another link is here already.
    @State private var added: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                if let added {
                    Label("\(added) is in Library now.", systemImage: "checkmark.circle")
                        .foregroundStyle(Color.slSuccess)
                }
                Section(header: Text("Import from a Link").foregroundStyle(Color.slMuted)) {
                    TextField("https://example.com/app.ipa", text: $model.importURL)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .keyboardType(.URL)

                    Text("Paste a link that leads straight to an .ipa file. Its page opens then, and you can install it there.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)

                    Button {
                        importTask = Task {
                            added = nil
                            guard let imported = await model.importFromURL() else { return }
                            // The next link stays here until it is sent too.
                            guard model.importURL.isEmpty else { return added = imported.bundleName }
                            onImported(imported)
                            dismiss()
                        }
                    } label: {
                        if model.isLoading {
                            ProgressView()
                                .accessibilityLabel("Importing")
                                .frame(maxWidth: .infinity)
                        } else {
                            Label("Import App File", systemImage: "square.and.arrow.down")
                                .frame(maxWidth: .infinity)
                        }
                    }
                    .sidelinkProminentButton()
                    .disabled(model.importURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.isLoading)
                }
            }
            .navigationTitle("Import an App File")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
        .onDisappear { importTask?.cancel() }
        .showsProblems(of: model)
        .presentationDetents([.medium])
    }
}
