import SwiftUI
import VisionKit

struct SettingsTab: View {
    @ObservedObject var model: HelperViewModel
    @ObservedObject var permissions: PermissionCoordinator
    @AppStorage("backgroundRefreshIntervalMinutes") private var backgroundRefreshIntervalMinutes = 30
    @State private var showPairingSheet = false
    @State private var appleSheetMode: AppleAccountSheetMode?
    @State private var deleteConfirmation: DestructiveConfirmation?
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        NavigationStack {
            ZStack {
                SidelinkBackdrop(accent: .slAccent)
                    .ignoresSafeArea()

                ScrollView {
                    VStack(spacing: 24) {
                        settingsHero
                        helperCard
                        permissionsCard
                        appleAccountsCard
                        managementCard
                        automaticRenewalCard
                        if model.isPaired, model.primarySigningAccount != nil || !model.devices.isEmpty || model.loadState(.devices).problem != nil {
                            currentSetupCard
                        }
                        aboutCard

                        if model.isPaired {
                            connectionCard
                        }
                    }
                    .padding(.vertical, 20)
                }
            }
            .refreshable {
                await model.refreshAll()
                await permissions.refreshStatuses()
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Text("Settings")
                        .font(.headline.weight(.semibold))
                }
            }
            .sheet(isPresented: $showPairingSheet) {
                PairingSheet(model: model)
                    .keepsProblems(of: model)
            }
            .sheet(item: $appleSheetMode) { mode in
                AppleAccountSheet(model: model, mode: mode)
                    .keepsProblems(of: model)
            }
            .sheet(item: $model.accountRemoval) { removal in
                AccountRemovalSheet(removal: removal) { Task { await model.deleteAppleAccount(removal.account.id) } }
            }
            .alert(
                deleteConfirmation?.title ?? "Confirm",
                isPresented: Binding(
                    get: { deleteConfirmation != nil },
                    set: { if !$0 { deleteConfirmation = nil } }
                )
            ) {
                Button(deleteConfirmation?.buttonLabel ?? "Delete", role: .destructive) {
                    deleteConfirmation?.action()
                    deleteConfirmation = nil
                }
                Button("Cancel", role: .cancel) { deleteConfirmation = nil }
            } message: {
                Text(deleteConfirmation?.message ?? "")
            }
        }
    }

    private var settingsHero: some View {
        VStack(alignment: .leading, spacing: 18) {
            SidelinkSectionIntro(eyebrow: "Settings", title: "Your Setup", subtitle: "Pairing, Apple Accounts, permissions and automatic renewal.")

            // Three tiles in a row when they fit at their natural width; otherwise
            // counts share a row and the connection tile gets its own, and at
            // the largest text sizes every tile stacks.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    accountsTile
                    devicesTile
                    hostTile
                }

                VStack(spacing: 12) {
                    HStack(spacing: 12) {
                        accountsTile
                        devicesTile
                    }
                    hostTile
                }

                VStack(spacing: 12) {
                    accountsTile
                    devicesTile
                    hostTile
                }
            }
        }
        .liquidPanel()
        .padding(.horizontal, 20)
    }

    private var accountsTile: some View {
        SidelinkMetricTile(label: "Apple Accounts", value: model.loadState(.accounts).number(model.accounts.count))
    }

    private var devicesTile: some View {
        SidelinkMetricTile(label: "Devices", value: model.loadState(.devices).number(model.devices.count), tint: .slAccent2)
    }

    private var hostTile: some View {
        SidelinkMetricTile(label: "Your computer", value: model.hostConnectionLabel, tint: model.hostReachable ? .slSuccess : .slWarning)
    }

    private var helperCard: some View {
        VStack(alignment: .leading, spacing: 16) {
            SidelinkSectionIntro(eyebrow: "Pairing", title: model.isPaired ? "Paired" : "Pair with Your Computer", subtitle: model.isPaired ? "This device was paired with \(model.serverName.isEmpty ? "SideLink" : model.serverName). Below you see whether it answers." : "Open SideLink on your computer and enter the code it shows, or scan the QR code.")

            SidelinkTileRow {
                SidelinkStatusTile(
                    label: "Connection",
                    value: model.sseConnected ? "Connected" : model.hostConnectionLabel,
                    detail: model.serverName.isEmpty ? "SideLink" : model.serverName,
                    tint: model.hostReachable ? .slSuccess : .slWarning
                )
                SidelinkStatusTile(
                    label: "Version",
                    value: model.serverVersion.isEmpty ? "Unknown" : "v\(model.serverVersion)",
                    detail: "On your computer",
                    tint: .slAccent2
                )
            }

            Button {
                showPairingSheet = true
            } label: {
                Label(model.isPaired ? "Pair Again" : "Pair", systemImage: "number")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.sidelinkQuickAction)

            VStack(alignment: .leading, spacing: 10) {
                Text("Computers on Your Network")
                    .font(.headline)
                if model.discoveredBackends.isEmpty {
                    HStack(spacing: 10) {
                        ProgressView()
                            .controlSize(.small)
                        Text("Looking…")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                } else {
                    ForEach(model.discoveredBackends) { backend in
                        Button {
                            SidelinkHaptics.selection()
                            model.applyDiscoveredBackend(backend)
                            showPairingSheet = true
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: "desktopcomputer")
                                    .foregroundStyle(Color.slAccent)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(backend.name)
                                        .foregroundStyle(.primary)
                                    Text(backend.url)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.caption)
                                    .foregroundStyle(.tertiary)
                            }
                            .padding(14)
                            .background((colorScheme == .dark ? Color.white.opacity(0.06) : Color.white.opacity(0.72)), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .liquidPanel()
        .padding(.horizontal, 20)
    }

    private var permissionsCard: some View {
        VStack(alignment: .leading, spacing: 16) {
            SidelinkSectionIntro(eyebrow: "Permissions", title: "What SideLink May Do", subtitle: "You change these in the settings of iOS.")

            SidelinkTileRow {
                SidelinkStatusTile(label: "Notify", value: permissions.notifications.statusLabel, tint: permissions.notifications.tint)
                SidelinkStatusTile(label: "Network", value: permissions.localNetwork.statusLabel, tint: permissions.localNetwork.tint)
            }

            VStack(spacing: 10) {
                settingsPermissionRow(title: "Notifications", icon: "bell.badge", state: permissions.notifications, tint: .slAccent) {
                    Task { await permissions.requestNotificationsIfNeeded() }
                }
                settingsPermissionRow(title: "Local Network", icon: "dot.radiowaves.left.and.right", state: permissions.localNetwork, tint: .slSuccess) {
                    permissions.requestLocalNetworkIfNeeded(force: true)
                }
                settingsPermissionRow(title: "Background Refresh", icon: "clock.arrow.circlepath", state: permissions.backgroundRefresh, tint: .slWarning) {
                    permissions.openSystemSettings()
                }
            }
        }
        .liquidPanel()
        .padding(.horizontal, 20)
    }

    private var appleAccountsCard: some View {
        VStack(alignment: .leading, spacing: 16) {
            SidelinkSectionIntro(eyebrow: "Apple Accounts", title: "Your Apple Accounts", subtitle: model.isPaired ? "SideLink signs your apps with them. An installed app keeps the one it was installed with." : "Pair first, then add your Apple Account.")

            if !model.appleCodes.isEmpty || !model.accountsNeedingAttention.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    Label(
                        !model.appleCodes.isEmpty
                            ? "Apple wants a code for \(model.appleCodes.count == 1 ? model.appleCodes[0].appleId : "\(model.appleCodes.count) Apple Accounts")"
                            : model.accountToSignIn == nil
                                ? "\(model.accountsNeedingAttention.contains { $0.status == "locked" } ? "Apple has locked your Apple Account." : "SideLink cannot sign in to your Apple Account yet.") What to do is below."
                                : "SideLink cannot sign apps with one of your Apple Accounts until you sign in again.",
                        systemImage: "exclamationmark.shield.fill"
                    )
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Color.slWarning)

                    // Without an open request the first account that needs its owner starts a new one.
                    if !model.appleCodes.isEmpty {
                        ForEach(model.appleCodes) { code in
                            attentionButton(model.appleCodes.count == 1 ? "Enter the Code" : "Enter the Code for \(code.appleId)") { .enterCode(code, accounts: model.accounts) }
                        }
                    } else if let account = model.accountToSignIn {
                        attentionButton(whatGoesOn(with: account) ?? (account.needs == "code" ? "Enter the Code" : "Sign In Again")) { .signIn(to: account) }
                    }
                }
                .padding(16)
                .background(Color.orange.opacity(0.10), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            }

            LoadedList(
                // Without a pairing the line above says already what comes first.
                state: model.isPaired ? model.loadState(.accounts) : .loaded,
                isEmpty: model.accounts.isEmpty,
                isInCard: true,
                retry: { await model.refreshAll() }
            ) {
                VStack(alignment: .leading, spacing: 12) {
                    if let primary = model.primarySigningAccount {
                        Label("For New Installs", systemImage: "person.crop.circle.badge.checkmark")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)

                        SidelinkRow(alignment: .top) {
                            HStack(alignment: .top, spacing: 12) {
                                Image(systemName: "checkmark.circle.fill")
                                    .foregroundStyle(Color.slAccent)

                                VStack(alignment: .leading, spacing: 4) {
                                    AddressText(primary.appleId)
                                        .font(.subheadline.weight(.semibold))
                                    Text(primary.teamText)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                    if model.accounts.contains(where: { $0.id != primary.id && canBeChosen($0) }) {
                                        Text("To use another one, tap Use for New Installs below.")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                            }

                            Spacer()

                            PillBadge(text: "New installs", color: .slAccent, small: true)
                        }
                    } else {
                        Text("Choose which Apple Account new installs use.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(16)
                .background((colorScheme == .dark ? Color.white.opacity(0.06) : Color.white.opacity(0.72)), in: RoundedRectangle(cornerRadius: 20, style: .continuous))

                ForEach(model.accounts) { account in
                    VStack(alignment: .leading, spacing: 12) {
                        SidelinkRow(alignment: .top) {
                            HStack(alignment: .top, spacing: 12) {
                                Image(systemName: account.id == model.primarySigningAccountId ? "checkmark.circle.fill" : "person.crop.circle")
                                    .foregroundStyle(account.id == model.primarySigningAccountId ? Color.slAccent : .secondary)

                                VStack(alignment: .leading, spacing: 4) {
                                    AddressText(account.appleId)
                                        .font(.subheadline.weight(.semibold))
                                    Text(account.teamText)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                            }

                            Spacer()

                            VStack(alignment: .trailing, spacing: 6) {
                                if account.id == model.primarySigningAccountId {
                                    PillBadge(text: "New installs", color: .slAccent, small: true)
                                }
                                PillBadge(text: account.statusText, color: appleStatusColor(for: account), small: true)
                            }
                        }

                        if let lastAuthAt = account.lastAuthAt, !lastAuthAt.isEmpty {
                            Label("Last signed in \(relativeDate(lastAuthAt))", systemImage: "clock.badge.checkmark")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        } else {
                            Label("SideLink has not signed in with this Apple Account yet.", systemImage: "clock.badge.exclamationmark")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }

                        if let reason = account.whyItWaits {
                            Text(reason)
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }

                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 10) { accountActions(account) }
                            VStack(spacing: 10) { accountActions(account) }
                        }
                    }
                    .padding(16)
                    .background((colorScheme == .dark ? Color.white.opacity(0.06) : Color.white.opacity(0.72)), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                }
            } empty: {
                if model.isPaired {
                    Text("Add an Apple Account so your computer can sign apps with it.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }

            Button {
                appleSheetMode = .add
            } label: {
                Label(model.accounts.isEmpty ? "Add Apple Account" : "Add Another Apple Account", systemImage: "person.badge.plus")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.sidelinkQuickAction(tint: .slAccent2))
            .disabled(!model.isPaired)
        }
        .liquidPanel()
        .padding(.horizontal, 20)
    }

    private func attentionButton(_ title: String, opens mode: @escaping () -> AppleAccountSheetMode) -> some View {
        Button {
            appleSheetMode = mode()
        } label: {
            Text(title)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
        }
        .buttonStyle(.sidelinkQuickAction(tint: .slWarning))
    }

    private func canBeChosen(_ account: AccountDTO) -> Bool {
        account.status == "active" && account.id != model.primarySigningAccountId
    }

    @ViewBuilder
    private func accountActions(_ account: AccountDTO) -> some View {
        if canBeChosen(account) {
            Button {
                model.setPrimarySigningAccount(account.id)
            } label: {
                Label("Use for New Installs", systemImage: "checkmark.circle")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.sidelinkQuickAction(tint: .slAccent2))
        }

        if account.signInWay != .onComputer {
            Button {
                appleSheetMode = .signIn(to: account, pending: model.appleCode(for: account.appleId))
            } label: {
                Label(whatGoesOn(with: account) ?? (account.needs == "code" ? "Enter the Code" : account.status == "active" ? "Sign In Again" : "Sign In"), systemImage: "arrow.clockwise")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.sidelinkQuickAction)
        }

        Button(role: .destructive) {
            Task { await model.askToRemove(account) }
        } label: {
            Label("Remove", systemImage: "trash")
                .frame(maxWidth: .infinity)
        }
        .buttonStyle(.sidelinkQuickAction(tint: .slDanger))
        .disabled(model.goingOn(with: account.appleId) != nil)
        // This style looks the same when a button is off.
        .opacity(model.goingOn(with: account.appleId) == nil ? 1 : 0.4)
    }

    /// Instead of what somebody could press for. The button still opens the sheet, which shows it.
    private func whatGoesOn(with account: AccountDTO) -> String? {
        switch model.goingOn(with: account.appleId) {
        case .signsIn: return "Signing In…"
        case .checksCode: return "Checking…"
        case .sendsCode: return "Sending…"
        case .opensCode: return "Asking…"
        case nil: return nil
        }
    }

    private var managementCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            SidelinkSectionIntro(eyebrow: "More", title: "Look Closer", subtitle: "Logs, App IDs and certificates.")

            NavigationLink {
                LogsView(model: model)
            } label: {
                settingsLinkRow("Logs", systemImage: "text.alignleft")
            }

            NavigationLink {
                AppIDsView(model: model)
            } label: {
                settingsLinkRow("App IDs", systemImage: "app.badge")
            }

            NavigationLink {
                CertificatesView(model: model)
            } label: {
                settingsLinkRow("Certificates", systemImage: "checkmark.seal")
            }
        }
        .liquidPanel()
        .padding(.horizontal, 20)
    }

    private var automaticRenewalCard: some View {
        AutomaticRenewalCard(model: model, askEveryMinutes: $backgroundRefreshIntervalMinutes)
            .padding(.horizontal, 20)
    }

    private var currentSetupCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            SidelinkSectionIntro(eyebrow: "New installs", title: "What SideLink Will Use", subtitle: "Renewals keep the Apple Account and device they have.")

            if let selected = model.primarySigningAccount {
                SidelinkValueRow(title: "Apple Account", systemImage: "person.crop.circle.badge.checkmark", value: selected.appleId)
            }

            LoadedList(state: model.loadState(.devices), isEmpty: model.devices.isEmpty, isInCard: true, retry: { await model.refreshAll() }) {
                if model.devices.count == 1, let selected = model.selectedDevice {
                    SidelinkValueRow(title: "Device", systemImage: "iphone", value: selected.name)
                } else {
                    SidelinkRow(spacing: 8) {
                        Label("Device", systemImage: "iphone")
                        Spacer()
                        Picker("Device for New Installs", selection: $model.selectedDeviceUdid) {
                            if model.selectedDevice == nil {
                                // The one that was chosen is away.
                                Text("Choose a Device").tag(model.selectedDeviceUdid)
                            }
                            ForEach(model.devices) { device in
                                Text(device.name).tag(device.id)
                            }
                        }
                        .labelsHidden()
                        .pickerStyle(.menu)
                    }
                }
            } empty: {
                EmptyView()
            }
        }
        .liquidPanel()
        .padding(.horizontal, 20)
    }

    private var aboutCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            SidelinkSectionIntro(eyebrow: "About", title: "This App", subtitle: "Its version, and the one of iOS.")
            aboutRow("App", "SideLink")
            aboutRow("Version", Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0.0")
            aboutRow("Build", Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "1")
            aboutRow("System", UIDevice.current.systemName + " " + UIDevice.current.systemVersion)
        }
        .liquidPanel()
        .padding(.horizontal, 20)
    }

    private var connectionCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            SidelinkSectionIntro(eyebrow: "Connection", title: "Load Again or Disconnect", subtitle: "Disconnecting ends the pairing on this device.")

            Button {
                Task { await model.refreshAll() }
            } label: {
                Label("Load Everything Again", systemImage: "arrow.clockwise")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.sidelinkQuickAction)
            .disabled(model.isLoading)

            Button(role: .destructive) {
                SidelinkHaptics.impact(.light)
                deleteConfirmation = DestructiveConfirmation(
                    title: "Disconnect",
                    message: "Disconnect this device from \(model.serverName.isEmpty ? "your computer" : model.serverName)? To come back you have to pair again.",
                    buttonLabel: "Disconnect"
                ) {
                    model.clearPairing()
                    Task { await model.refreshAll() }
                }
            } label: {
                Label("Disconnect", systemImage: "link.badge.plus")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.sidelinkQuickAction(tint: .slDanger))
            .disabled(model.isPairing)
        }
        .liquidPanel()
        .padding(.horizontal, 20)
    }

    private func aboutRow(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label)
                .font(.caption)
                .foregroundStyle(.secondary)
            Spacer()
            Text(value)
                .font(.caption)
        }
        .padding(.vertical, 2)
    }

    private func settingsLinkRow(_ title: String, systemImage: String) -> some View {
        HStack {
            Label(title, systemImage: systemImage)
            Spacer()
            Image(systemName: "chevron.right")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .padding(14)
        .background((colorScheme == .dark ? Color.white.opacity(0.06) : Color.white.opacity(0.72)), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .contentShape(Rectangle())
    }

    private func appleStatusColor(for account: AccountDTO) -> Color {
        switch account.status {
        case "active": return .slSuccess
        case "requires_2fa": return .slWarning
        case "session_expired", "locked": return .slDanger
        default: return .slWarning
        }
    }

    private func relativeDate(_ iso: String) -> String {
        guard let date = SidelinkDateFormatting.parse(iso) else { return iso }
        return date.formatted(.relative(presentation: .named))
    }
}

enum AppleAccountSheetMode: Identifiable {
    case add
    /// The same form for an account that is there already.
    case form(AccountDTO)
    /// `opensCode` is what somebody pressed: to enter a code. Then no password goes out, whatever the list says by the time the sheet is there.
    case reauth(accountId: String, opensCode: Bool)

    /// A code that was asked for with a typed password goes on in the form. The other way signs in with the saved one.
    static func signIn(to account: AccountDTO, pending: PendingAppleAuthContext? = nil) -> AppleAccountSheetMode {
        let isPending = pending?.isFor(account.appleId) == true
        if isPending && pending?.mode == .signIn || account.signInWay == .form { return .form(account) }
        return .reauth(accountId: account.id, opensCode: isPending || account.needs == "code")
    }

    static func enterCode(_ pending: PendingAppleAuthContext, accounts: [AccountDTO]) -> AppleAccountSheetMode {
        accounts.first { pending.isFor($0.appleId) }.map { .signIn(to: $0, pending: pending) } ?? .add
    }

    /// The open code of the account this sheet is about. `typed` is the address somebody has just signed in with here.
    func openCode(_ codes: [PendingAppleAuthContext], accounts: [AccountDTO], typed: String?) -> PendingAppleAuthContext? {
        if let typed { return codes.first { $0.isFor(typed) } }
        return codes.first { code in
            let owner = accounts.first { code.isFor($0.appleId) }?.id
            switch self {
            case .add: return owner == nil
            case .form(let account): return owner == account.id
            case .reauth(let accountId, _): return owner == accountId
            }
        }
    }

    /// Whose sheet it is. Nobody's yet before somebody has signed in with the form for a new one.
    func appleId(in accounts: [AccountDTO], typed: String?) -> String? {
        switch self {
        case .add: return typed
        case .form(let account): return typed ?? account.appleId
        case .reauth(let accountId, _): return typed ?? accounts.first { $0.id == accountId }?.appleId
        }
    }

    var id: String {
        switch self {
        case .add:
            return "add"
        case .form(let account):
            return "form-\(account.id)"
        case .reauth(let accountId, _):
            return "reauth-\(accountId)"
        }
    }
}

struct PairingPayloadActions: View {
    var title: String = "Scan the QR Code"
    var subtitle: String = "SideLink on your computer shows it next to the code."
    let onScanned: (String) -> Void
    @State private var showScanner = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title)
                .font(.headline)

            pairingActionButton(
                title: "Scan QR Code",
                subtitle: subtitle,
                systemImage: "qrcode.viewfinder",
                tint: .slAccent,
                disabled: !DataScannerViewController.isSupported
            ) {
                showScanner = true
            }

            if !DataScannerViewController.isSupported {
                Text("This device cannot scan QR codes. Enter the 6-digit code instead.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .sheet(isPresented: $showScanner) {
            PairingQRScannerSheet { payload in
                showScanner = false
                onScanned(payload)
            }
        }
    }

    private func pairingActionButton(
        title: String,
        subtitle: String,
        systemImage: String,
        tint: Color,
        disabled: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 10) {
                Image(systemName: systemImage)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(tint)
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.primary)
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.leading)
            }
            .frame(maxWidth: .infinity, minHeight: 136, alignment: .topLeading)
        }
        .buttonStyle(.sidelinkQuickAction(tint: tint))
        .disabled(disabled)
        .opacity(disabled ? 0.55 : 1)
    }
}

struct PairingQRScannerSheet: View {
    let onPayload: (String) -> Void
    /// Nil while iOS asks.
    @State private var access: CameraAccess.Answer?
    @Environment(\.dismiss) private var dismiss

    init(onPayload: @escaping (String) -> Void, access: CameraAccess.Answer? = nil) {
        self.onPayload = onPayload
        _access = State(initialValue: access)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                switch access {
                case nil:
                    ProgressView()
                case .ready:
                    PairingQRScannerRepresentable(onPayload: onPayload) { access = .unavailable }
                case .notAllowed:
                    instead(title: "SideLink May Not Use the Camera", text: "Enter the 6-digit code instead, or allow the camera in the settings of iOS.")
                    Button("Open Settings") { PermissionCoordinator.shared.openSystemSettings() }
                        .buttonStyle(.bordered)
                case .unavailable:
                    instead(title: "The Camera Did Not Start", text: "Enter the 6-digit code instead, or try again.")
                    Button("Try Again") { Task { await ask() } }
                        .buttonStyle(.bordered)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .task {
                if access == nil { await ask() }
            }
            .navigationTitle("Scan QR Code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }

    private func ask() async {
        access = nil
        access = await CameraAccess().ask()
    }

    private func instead(title: String, text: String) -> some View {
        NothingHere(icon: "qrcode.viewfinder", title: title, text: text)
            .padding(.horizontal, 24)
    }
}

private struct PairingQRScannerRepresentable: UIViewControllerRepresentable {
    typealias UIViewControllerType = DataScannerViewController

    let onPayload: (String) -> Void
    let onFailure: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onPayload: onPayload)
    }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let controller = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .balanced,
            recognizesMultipleItems: false,
            isHighFrameRateTrackingEnabled: false,
            isHighlightingEnabled: true
        )
        controller.delegate = context.coordinator
        do {
            try controller.startScanning()
        } catch {
            // Not while SwiftUI builds the view.
            Task { onFailure() }
        }
        return controller
    }

    func updateUIViewController(_ uiViewController: DataScannerViewController, context: Context) {}

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        private let onPayload: (String) -> Void
        private var hasScannedPayload = false

        init(onPayload: @escaping (String) -> Void) {
            self.onPayload = onPayload
        }

        func dataScanner(_ dataScanner: DataScannerViewController, didTapOn item: RecognizedItem) {
            handle(item)
        }

        func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            guard let firstItem = addedItems.first else {
                return
            }
            handle(firstItem)
        }

        private func handle(_ item: RecognizedItem) {
            guard !hasScannedPayload else {
                return
            }
            guard case .barcode(let barcode) = item,
                  let payload = barcode.payloadStringValue,
                  !payload.isEmpty
            else {
                return
            }

            hasScannedPayload = true
            onPayload(payload)
        }
    }
}

struct PairingSheet: View {
    @ObservedObject var model: HelperViewModel
    @Environment(\.dismiss) private var dismiss
    @State private var pairingFocusTrigger = 0
    @State private var localError: String?
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        NavigationStack {
            ZStack {
                SidelinkBackdrop(accent: .slAccent)
                    .ignoresSafeArea()

                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        VStack(alignment: .leading, spacing: 16) {
                            SidelinkSectionIntro(
                                eyebrow: "Pairing",
                                title: model.isPaired ? "Pair Again" : "Pair with Your Computer",
                                subtitle: "Open SideLink on your computer. It shows a 6-digit code and a QR code."
                            )

                            SidelinkTileRow {
                                SidelinkStatusTile(
                                    label: "Connection",
                                    value: model.isPaired ? "Paired" : "Not paired",
                                    detail: model.serverName.isEmpty ? "No computer yet" : model.serverName,
                                    tint: model.isPaired ? .slSuccess : .slWarning
                                )
                                SidelinkStatusTile(
                                    label: "Computers",
                                    value: model.discoveredBackends.isEmpty ? "Looking" : "\(model.discoveredBackends.count) found",
                                    detail: "On your network",
                                    tint: .slAccent2
                                )
                            }

                            if let summary = model.primarySigningSummary {
                                Text(summary)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .liquidPanel()

                        VStack(alignment: .leading, spacing: 14) {
                            SidelinkSectionIntro(
                                eyebrow: "With the code",
                                title: "Choose Your Computer and Enter Its Code",
                                subtitle: "Tap your computer below or type its address, then enter the 6-digit code."
                            )

                            TextField("Address of your computer", text: $model.backendURL)
                                .autocorrectionDisabled()
                                .textInputAutocapitalization(.never)
                                .sidelinkField()
                                .disabled(model.isPairing)

                            if model.isPaired {
                                Text("Nothing changes until your computer accepts the new code.")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }

                            if !model.discoveredBackends.isEmpty {
                                VStack(alignment: .leading, spacing: 10) {
                                    Text("Computers on Your Network")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(.secondary)

                                    ForEach(model.discoveredBackends) { backend in
                                        Button {
                                            model.applyDiscoveredBackend(backend)
                                            pairingFocusTrigger += 1
                                        } label: {
                                            HStack(spacing: 14) {
                                                Image(systemName: "desktopcomputer")
                                                    .font(.headline)
                                                    .foregroundStyle(Color.slAccent)
                                                VStack(alignment: .leading, spacing: 4) {
                                                    Text(backend.name)
                                                        .font(.subheadline.weight(.semibold))
                                                        .foregroundStyle(.primary)
                                                    Text(backend.url)
                                                        .font(.caption)
                                                        .foregroundStyle(.secondary)
                                                        .lineLimit(1)
                                                }
                                                Spacer()
                                                Image(systemName: model.backendURL == backend.url ? "checkmark.circle.fill" : "arrow.up.left.and.arrow.down.right")
                                                    .foregroundStyle(model.backendURL == backend.url ? Color.slSuccess : Color.secondary.opacity(0.6))
                                            }
                                        }
                                        .buttonStyle(.plain)
                                        .sidelinkInsetPanel()
                                        .disabled(model.isPairing)
                                    }
                                }
                            }

                            PairingCodeEntryView(code: $model.pairingCode, onSubmit: {
                                Task {
                                    localError = nil
                                    let didPair = await model.pair()
                                    if didPair {
                                        dismiss()
                                    } else {
                                        localError = model.errorMessage
                                    }
                                }
                            }, isLoading: model.isPairing, autoFocus: false, focusTrigger: pairingFocusTrigger, showsHeader: false, buttonTitle: "Pair")
                        }
                        .liquidPanel()

                        PairingPayloadActions(
                            title: "Scan the QR Code",
                            subtitle: "It holds the address of your computer and the code."
                        ) { payload in
                            Task {
                                localError = nil
                                let didPair = await model.pairUsingPayload(payload)
                                if didPair {
                                    dismiss()
                                } else {
                                    localError = model.errorMessage
                                }
                            }
                        }
                        .liquidPanel()
                        .disabled(model.isPairing)

                        if let error = localError {
                            Label(error, systemImage: "exclamationmark.triangle.fill")
                                .labelStyle(.sidelinkMessage)
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(Color.slDanger)
                                .padding(16)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background((colorScheme == .dark ? Color.red.opacity(0.16) : Color.red.opacity(0.10)), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                        }
                    }
                    .padding(.horizontal, 20)
                    .padding(.vertical, 18)
                }
            }
            .navigationTitle("Pair")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

private extension SettingsTab {
    func settingsPermissionRow(
        title: String,
        icon: String,
        state: SidelinkPermissionState,
        tint: Color,
        action: @escaping () -> Void
    ) -> some View {
        SidelinkRow {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .foregroundStyle(tint)
                    .font(.title3)
                    .frame(minWidth: 28)

                VStack(alignment: .leading, spacing: 4) {
                    Text(title)
                        .font(.subheadline.weight(.semibold))
                    Text(state.statusLabel)
                        .font(.caption)
                        .foregroundStyle(state.tint)
                }
            }

            Spacer()

            Button(state.actionLabel) {
                if state == .denied {
                    permissions.openSystemSettings()
                } else {
                    action()
                }
            }
            .buttonStyle(.borderedProminent)
            .tint(state.tint)
            .disabled(state == .requesting || state == .unavailable)
        }
        .padding(16)
        .background((colorScheme == .dark ? Color.white.opacity(0.06) : Color.white.opacity(0.72)), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }
}

struct AppleAccountSheet: View {
    @ObservedObject var model: HelperViewModel
    let mode: AppleAccountSheetMode
    @Environment(\.dismiss) private var dismiss
    @State private var appleId = ""
    @State private var password = ""
    @State private var twoFACode = ""
    @State private var codePress: AppleCodePress?
    @State private var startedReauth = false
    /// The address of the last sign-in from this form, or of the code or the sign-in it opened with.
    @State private var typed: String?
    /// A sign-in that was going on here has ended well. Nobody pressed for it in this sheet, so it stays and says so.
    @State private var hasSignedIn = false
    @State private var presence = Presence()

    /// Whether this very sheet is still there. What was pressed in it goes on without it, and must not close one that was
    /// opened since.
    private final class Presence { var isHere = true }

    init(model: HelperViewModel, mode: AppleAccountSheetMode, typed: String? = nil, password: String = "", code: String = "", hasSignedIn: Bool = false) {
        self.model = model
        self.mode = mode
        _typed = State(initialValue: typed)
        _appleId = State(initialValue: typed ?? "")
        _password = State(initialValue: password)
        _hasSignedIn = State(initialValue: hasSignedIn)
        _twoFACode = State(initialValue: code)
    }

    var body: some View {
        NavigationStack {
            Form {
                if let pending = pendingContext {
                    Section(header: Text("Code from Apple").foregroundStyle(Color.slMuted)) {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(pending.appleId)
                                .font(.headline)
                            Text(pending.codeHint ?? "Enter the 6-digit code from Apple.")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                            if let news = pending.news {
                                Text(news)
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .accessibilityElement(children: .combine)

                        // Next to the field, because the number pad covers the end of the form.
                        if underWay == .opensCode {
                            waiting(for: .opensCode)
                        } else if let problem = problem ?? pending.codeProblem {
                            Label(problem, systemImage: "exclamationmark.triangle")
                                .labelStyle(.sidelinkMessage)
                                .font(.footnote)
                                .foregroundStyle(Color.slDanger)
                        }

                        TextField("123456", text: $twoFACode)
                            .keyboardType(.numberPad)
                            .textInputAutocapitalization(.never)
                            .accessibilityLabel("Code from Apple")

                        Button {
                            Task { await press { await model.submitAppleCode(twoFACode, for: pending.appleId) } }
                        } label: {
                            Label(underWay == .checksCode ? "Checking…" : "Submit Code", systemImage: "checkmark.shield")
                                .frame(maxWidth: .infinity)
                        }
                        .sidelinkProminentButton()
                        .disabled(twoFACode.trimmingCharacters(in: .whitespacesAndNewlines).count != 6 || underWay != nil)

                    }

                    Section(header: Text("No code?").foregroundStyle(Color.slMuted)) {
                        Button(underWay == .sendsCode ? "Sending…" : "Send a New Code") {
                            requestCode()
                        }
                        .disabled(underWay != nil)

                        ForEach(pending.trustedPhoneNumbers) { phone in
                            Button("Send an SMS to \(phone.numberWithDialCode)") {
                                requestCode(phoneId: phone.id)
                            }
                            .disabled(underWay != nil)
                        }
                    }
                } else if !hasForm {
                    Section(header: Text(isOnlyForComputer ? "What to Do" : "Sign In to Apple Again").foregroundStyle(Color.slMuted)) {
                        if let account {
                            Text(account.appleId)
                                .font(.headline)
                            if !isOnlyForComputer, let lastAuthAt = account.lastAuthAt, !lastAuthAt.isEmpty {
                                Text("Last signed in \(relativeDate(lastAuthAt)). SideLink needs this for installs and renewals.")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            }
                        }

                        if let kind = underWay {
                            waiting(for: kind)
                        } else if hasSignedIn {
                            signedIn
                        } else if isOnlyForComputer {
                            if let whatToDo {
                                Text(whatToDo)
                                    .font(.subheadline)
                            }
                        } else if case .reauth(let accountId, _) = mode {
                            Button {
                                Task { await press { await model.reauthenticateAppleAccount(accountId: accountId) } }
                            } label: {
                                Label("Sign In Again", systemImage: "arrow.clockwise")
                                    .frame(maxWidth: .infinity)
                            }
                            .sidelinkProminentButton()
                        }
                    }
                } else {
                    Section(header: Text("Sign In to Apple").foregroundStyle(Color.slMuted)) {
                        TextField("name@example.com", text: $appleId)
                            .textInputAutocapitalization(.never)
                            .keyboardType(.emailAddress)
                            .autocorrectionDisabled()
                            .accessibilityLabel("Apple Account")
                            .disabled(underWay != nil)

                        SecureField("Password", text: $password)
                            .disabled(underWay != nil)

                        // The answer to a press can say the same, below.
                        if let kind = underWay ?? model.goingOn(with: entered) {
                            waiting(for: kind)
                        } else if hasSignedIn {
                            signedIn
                        } else if formNote != problem {
                            Text(formNote)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }

                        Button {
                            typed = entered
                            hasSignedIn = false
                            Task { await press { await model.signInAppleAccount(appleId: appleId, password: password) } }
                        } label: {
                            Label("Sign In", systemImage: "person.badge.key")
                                .frame(maxWidth: .infinity)
                        }
                        .sidelinkProminentButton()
                        .disabled(entered.isEmpty || password.isEmpty || underWay != nil || model.goingOn(with: entered) != nil)
                    }
                }

                if pendingContext == nil, let error = problem, error != whatToDo {
                    Section {
                        Label(error, systemImage: "exclamationmark.triangle")
                            .labelStyle(.sidelinkMessage)
                            .foregroundStyle(Color.slDanger)
                            .font(.footnote)
                    }
                }
            }
            .navigationTitle(navigationTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        // Somebody has signed in with the code elsewhere. When it is just over, the message stays here.
        .onChange(of: pendingContext?.requestId) { before, now in
            if before != nil, now == nil, underWay != .signsIn, underWay != .opensCode, isSettled { dismiss() }
        }
        // It goes on being about this account when the code is over, so it can say so and has the address ready. The same
        // for a sign-in that goes on since this form was open before.
        .onChange(of: pendingContext?.appleId ?? signInToTakeOver, initial: true) { _, now in
            guard let now, case .add = mode else { return }
            typed = now
            if appleId.isEmpty { appleId = now }
        }
        .onChange(of: pendingContext?.code) { before, now in
            guard let before else { return }
            twoFACode = AppleCodePress.left(of: twoFACode, from: before, to: now, after: codePress)
            if now == nil { codePress = nil }
        }
        .onChange(of: underWay) { was, _ in
            if was != nil, isDone, let address, model.accounts.contains(where: { $0.status == "active" && PendingAppleAuthContext.key(of: $0.appleId) == PendingAppleAuthContext.key(of: address) }) { hasSignedIn = true }
        }
        // That was about the address before.
        .onChange(of: appleId) { before, _ in if !before.isEmpty { hasSignedIn = false } }
        .onAppear { presence.isHere = true }
        .onDisappear {
            presence.isHere = false
            // Somebody has read it here.
            if let address { model.appleSignInProblems[PendingAppleAuthContext.key(of: address)] = nil }
            if case .reauth(let accountId, _) = mode { model.applePasswordsToType.remove(accountId) }
        }
        .onChange(of: hasForm ? account?.appleId : nil, initial: true) { _, now in
            if let now, appleId.isEmpty { appleId = now }
        }
        .task {
            if case .reauth(let accountId, let opensCode) = mode, !startedReauth {
                startedReauth = true
                await press { await model.reauthenticateAppleAccount(accountId: accountId, onlyOpensCode: opensCode) }
            }
        }
    }

    /// The code before it stops working, so it goes when the new one is there. An older computer does not count them.
    private func requestCode(phoneId: Int? = nil) {
        guard let pending = pendingContext, underWay == nil else { return }
        let typed = twoFACode
        codePress = AppleCodePress(on: pending.code, typed: typed)
        Task {
            await model.requestNewAppleCode(for: pending.appleId, phoneId: phoneId)
            // None came, so nobody waits here any more.
            if pendingContext?.code == pending.code, underWay == nil { codePress = nil }
            if pending.codesSent == nil, problem == nil, twoFACode == typed { twoFACode = "" }
        }
    }

    /// The account of this sheet, as it is now.
    private var account: AccountDTO? {
        switch mode {
        case .add: return nil
        case .form(let account): return model.accounts.first { $0.id == account.id }
        case .reauth(let accountId, _): return model.accounts.first { $0.id == accountId }
        }
    }

    /// To sign in again does not end a lock, for example. So this sheet says what does, and offers nothing else.
    private var isOnlyForComputer: Bool { account?.signInWay == .onComputer }

    /// Whether there is something to type. What is saved can turn out not to work after this sheet has opened, and the
    /// same button again would only fail again.
    private var hasForm: Bool {
        if isOnlyForComputer { return false }
        guard case .reauth(let accountId, _) = mode else { return true }
        return account?.signInWay == .form || model.applePasswordsToType.contains(accountId)
    }

    private var pendingContext: PendingAppleAuthContext? {
        mode.openCode(model.appleCodes, accounts: model.accounts, typed: typed)
    }

    /// Whose sheet it is, if anybody's yet.
    private var address: String? { mode.appleId(in: model.accounts, typed: typed) }

    /// Only about the account of this sheet.
    private var problem: String? {
        model.appleSignInProblem(for: pendingContext?.appleId ?? address)
    }

    /// What goes on with the account of this sheet. Whatever goes on with another one is no business of this sheet.
    private var underWay: AppleErrand.Kind? { model.goingOn(with: pendingContext?.appleId ?? address) }

    private var entered: String { appleId.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// What helps when nothing in this sheet does, and why it does not.
    private var whatToDo: String? { isOnlyForComputer ? account?.whyItWaits ?? problem : nil }

    /// Somebody has closed this form while a new account was signing in, and opens it again. One that is there already
    /// has a place of its own.
    private var signInToTakeOver: String? {
        guard case .add = mode, typed == nil else { return nil }
        let saved = Set(model.accounts.map { PendingAppleAuthContext.key(of: $0.appleId) })
        return model.appleErrands.first { $0.value.kind == .signsIn && !saved.contains($0.key) }?.value.appleId
    }

    /// Nothing is left to do or to read here.
    private var isDone: Bool { underWay == nil && isSettled }

    private var isSettled: Bool {
        guard pendingContext == nil, problem == nil, !isOnlyForComputer else { return false }
        if case .reauth = mode { return !hasForm }
        return true
    }

    /// Something somebody pressed here. When it has ended well, this sheet closes, if it is still there.
    private func press(_ work: () async -> Void) async {
        let presence = presence
        await work()
        if presence.isHere, isDone { dismiss() }
    }

    private var signedIn: some View {
        Label("Signed in to Apple", systemImage: "checkmark.circle")
            .labelStyle(.sidelinkMessage)
            .foregroundStyle(Color.slSuccess)
    }

    private func waiting(for kind: AppleErrand.Kind) -> some View {
        HStack(spacing: 12) {
            ProgressView()
            Text(words(for: kind))
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    private func words(for kind: AppleErrand.Kind) -> String {
        switch kind {
        case .signsIn: return "Signing in to Apple. The first time this can take a minute, and longer on a slow connection."
        case .opensCode: return "Asking your computer for the code…"
        case .checksCode: return "Checking the code…"
        case .sendsCode: return "Asking Apple for a new code…"
        }
    }

    private var navigationTitle: String {
        switch mode {
        case .add:
            return pendingContext == nil ? "Add Apple Account" : "Code from Apple"
        case .form, .reauth:
            return pendingContext != nil ? "Code from Apple" : isOnlyForComputer ? "Apple Account" : "Sign In Again"
        }
    }

    private var formNote: String {
        if let account { return account.whyItWaits ?? "Enter the password you use at Apple now." }
        return "New installs use the first Apple Account you add. You can change that in Settings."
    }

    private func relativeDate(_ iso: String) -> String {
        guard let date = SidelinkDateFormatting.parse(iso) else { return iso }
        return date.formatted(.relative(presentation: .named))
    }
}
