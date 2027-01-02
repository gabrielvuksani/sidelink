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
        SidelinkMetricTile(label: "Your computer", value: model.hostConnectionLabel, tint: model.computer == .answers ? .slSuccess : .slWarning)
    }

    private var helperCard: some View {
        VStack(alignment: .leading, spacing: 16) {
            SidelinkSectionIntro(eyebrow: "Pairing", title: model.isPaired ? "Paired" : "Pair with Your Computer", subtitle: model.isPaired ? "This device was paired with \(model.serverName.isEmpty ? "SideLink" : model.serverName). Below you see whether it answers." : "Open SideLink on your computer and enter the code it shows, or scan the QR code.")

            SidelinkTileRow {
                SidelinkStatusTile(
                    label: "Connection",
                    value: model.sseConnected && model.computer == .answers ? "Connected" : model.hostConnectionLabel,
                    detail: model.serverName.isEmpty ? "SideLink" : model.serverName,
                    tint: model.computer == .answers ? .slSuccess : .slWarning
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

            if model.pendingAppleAuth != nil || !model.accountsNeedingAttention.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    Label(
                        model.pendingAppleAuth != nil
                            ? "Apple wants a code for \(model.pendingAppleAuth?.appleId ?? "your Apple Account")"
                            : "SideLink cannot sign apps with one of your Apple Accounts until you sign in again.",
                        systemImage: "exclamationmark.shield.fill"
                    )
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Color.slWarning)

                    Button {
                        // Without an open request the first account that needs its owner starts a new one.
                        let accountId = model.pendingAppleAuth.map(\.accountId) ?? model.accountsNeedingAttention.first?.id
                        appleSheetMode = accountId.map { .reauth(accountId: $0) } ?? .add
                    } label: {
                        Text(model.pendingAppleAuth != nil ? "Enter the Code" : "Sign In Again")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.sidelinkQuickAction(tint: .slWarning))
                }
                .padding(16)
                .background(Color.slWarning.opacity(0.10), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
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

        Button {
            appleSheetMode = .reauth(accountId: account.id)
        } label: {
            Label(account.status == "active" ? "Sign In Again" : "Sign In", systemImage: "arrow.clockwise")
                .frame(maxWidth: .infinity)
        }
        .buttonStyle(.sidelinkQuickAction)

        Button(role: .destructive) {
            Task { await model.askToRemove(account) }
        } label: {
            Label("Remove", systemImage: "trash")
                .frame(maxWidth: .infinity)
        }
        .buttonStyle(.sidelinkQuickAction(tint: .slDanger))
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
            .disabled(model.isLooking)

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
        case "session_expired": return .slDanger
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
    case reauth(accountId: String)

    var id: String {
        switch self {
        case .add:
            return "add"
        case .reauth(let accountId):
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
                            }, isLoading: model.isLoading || model.isPairing, autoFocus: false, focusTrigger: pairingFocusTrigger, showsHeader: false, buttonTitle: "Pair")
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
                                .background((colorScheme == .dark ? Color.slDanger.opacity(0.16) : Color.slDanger.opacity(0.10)), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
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
            .sidelinkProminentButton(tint: state.tint)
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
    @State private var startedReauth = false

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
                        }
                        .accessibilityElement(children: .combine)

                        // Next to the field, because the number pad covers the end of the form.
                        if let problem = model.errorMessage ?? pending.codeProblem {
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
                            Task {
                                await model.submitPendingAppleAccount2FA(code: twoFACode)
                                if model.pendingAppleAuth == nil, model.errorMessage == nil {
                                    dismiss()
                                }
                            }
                        } label: {
                            Label("Submit Code", systemImage: "checkmark.shield")
                                .frame(maxWidth: .infinity)
                        }
                        .sidelinkProminentButton()
                        .disabled(twoFACode.trimmingCharacters(in: .whitespacesAndNewlines).count != 6 || model.isLoading)

                    }

                    Section(header: Text("No code?").foregroundStyle(Color.slMuted)) {
                        Button("Send a New Code") {
                            requestCode()
                        }
                        .disabled(model.isLoading)

                        ForEach(pending.trustedPhoneNumbers) { phone in
                            Button("Send an SMS to \(phone.numberWithDialCode)") {
                                requestCode(phoneId: phone.id)
                            }
                            .disabled(model.isLoading)
                        }
                    }
                } else if case .reauth(let accountId) = mode {
                    Section(header: Text("Sign In to Apple Again").foregroundStyle(Color.slMuted)) {
                        if let account = model.accounts.first(where: { $0.id == accountId }) {
                            Text(account.appleId)
                                .font(.headline)
                            if let lastAuthAt = account.lastAuthAt, !lastAuthAt.isEmpty {
                                Text("Last signed in \(relativeDate(lastAuthAt)). SideLink needs this for installs and renewals.")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            }
                        }

                        if model.isLoading {
                            HStack(spacing: 12) {
                                ProgressView()
                                Text("Asking Apple whether it wants a code…")
                                    .foregroundStyle(.secondary)
                            }
                        } else {
                            Button {
                                Task { await beginReauth(accountId: accountId, forceRestart: true) }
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

                        SecureField("Password", text: $password)

                        Text("New installs use the first Apple Account you add. You can change that in Settings.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)

                        Button {
                            Task {
                                await model.signInAppleAccount(appleId: appleId, password: password)
                                if model.pendingAppleAuth == nil, model.errorMessage == nil {
                                    dismiss()
                                }
                            }
                        } label: {
                            Label("Sign In", systemImage: "person.badge.key")
                                .frame(maxWidth: .infinity)
                        }
                        .sidelinkProminentButton()
                        .disabled(appleId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || password.isEmpty || model.isLoading)
                    }
                }

                if pendingContext == nil, let error = model.errorMessage {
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
        .task {
            if case .reauth(let accountId) = mode {
                await beginReauth(accountId: accountId, forceRestart: false)
            }
        }
    }

    /// The code before it stops working, so the field starts empty again.
    private func requestCode(phoneId: Int? = nil) {
        Task {
            await model.requestNewAppleCode(phoneId: phoneId)
            if model.errorMessage == nil { twoFACode = "" }
        }
    }

    private var pendingContext: PendingAppleAuthContext? {
        guard let pending = model.pendingAppleAuth else { return nil }
        switch mode {
        case .add:
            return pending.mode == .signIn ? pending : nil
        case .reauth(let accountId):
            return pending.mode == .reauth && pending.accountId == accountId ? pending : nil
        }
    }

    private var navigationTitle: String {
        switch mode {
        case .add:
            return pendingContext == nil ? "Add Apple Account" : "Code from Apple"
        case .reauth:
            return pendingContext == nil ? "Sign In Again" : "Code from Apple"
        }
    }

    private func beginReauth(accountId: String, forceRestart: Bool) async {
        guard forceRestart || !startedReauth else { return }
        startedReauth = true
        await model.reauthenticateAppleAccount(accountId: accountId)
        if model.pendingAppleAuth == nil, model.errorMessage == nil {
            dismiss()
        }
    }

    private func relativeDate(_ iso: String) -> String {
        guard let date = SidelinkDateFormatting.parse(iso) else { return iso }
        return date.formatted(.relative(presentation: .named))
    }
}
