import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

struct OnboardingView: View {
    enum Step: Int, CaseIterable {
        case welcome
        case permissions
        case pairing
        case finish

        var title: String {
            switch self {
            case .welcome: return "Welcome"
            case .permissions: return "Permissions"
            case .pairing: return "Pair"
            case .finish: return "Start"
            }
        }
    }

    @ObservedObject var model: HelperViewModel
    @ObservedObject var permissions: PermissionCoordinator
    @Binding var completed: Bool

    @State var step: Step = .welcome
    @State private var pairingFocusTrigger = 0
    @State private var showPairingTroubleshooting = false
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        NavigationStack {
            ZStack {
                SidelinkBackdrop(accent: .slAccent)
                    .ignoresSafeArea()

                VStack(spacing: 0) {
                    header

                    TabView(selection: $step) {
                        welcomeStep.tag(Step.welcome)
                        permissionsStep.tag(Step.permissions)
                        pairingStep.tag(Step.pairing)
                        finishStep.tag(Step.finish)
                    }
                    .tabViewStyle(.page(indexDisplayMode: .never))

                    footer
                }
            }
        }
        .interactiveDismissDisabled()
        .task {
            await permissions.requestAllIfNeeded()
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                HStack(spacing: 14) {
                    SidelinkBrandIcon(size: 44)

                    VStack(alignment: .leading, spacing: 4) {
                        Text("SideLink")
                            .font(.system(size: 26, weight: .bold, design: .rounded))
                        Text("On This Device")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Color.slAccent)
                    }
                }
                Spacer()
                if step != .finish {
                    Button("Skip") {
                        completed = true
                    }
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
                }
            }

            HStack(spacing: 10) {
                ForEach(Step.allCases, id: \.rawValue) { item in
                    VStack(alignment: .leading, spacing: 6) {
                        Capsule()
                            .fill(item.rawValue <= step.rawValue ? Color.slAccent : Color.secondary.opacity(0.18))
                            .frame(height: 5)
                        HStack(spacing: 4) {
                            Text("\(item.rawValue + 1)")
                                .font(.caption2.weight(.heavy).monospacedDigit())
                                .foregroundStyle(item == step ? Color.slAccent : .secondary)
                            // Four names in a line break apart at large text sizes. The page has its own title.
                            if !dynamicTypeSize.isAccessibilitySize {
                                Text(item.title)
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(item == step ? .primary : .secondary)
                            }
                        }
                    }
                }
            }
            .accessibilityHidden(true)

            Text("Step \(step.rawValue + 1) of \(Step.allCases.count)")
                .font(.caption2)
                .foregroundStyle(.secondary)
                .accessibilityLabel("Step \(step.rawValue + 1) of \(Step.allCases.count), \(step.title)")
        }
        .padding(.horizontal, 24)
        .padding(.top, 14)
        .padding(.bottom, 8)
    }

    private var footer: some View {
        VStack(spacing: 12) {
            if let error = model.errorMessage, step == .pairing {
                VStack(alignment: .leading, spacing: 8) {
                    Label(error, systemImage: "exclamationmark.triangle")
                        .font(.footnote)
                        .foregroundStyle(Color.slDanger)

                    if showPairingTroubleshooting {
                        VStack(alignment: .leading, spacing: 6) {
                            pairingTip(icon: "wifi", text: "Check that this device and your computer are on the same Wi-Fi")
                            pairingTip(icon: "desktopcomputer", text: "Check that SideLink runs on your computer and shows the code")
                            pairingTip(icon: "number", text: "Check that you typed the newest code")
                            pairingTip(icon: "globe", text: "Type the address of your computer if it does not show up by itself")
                            pairingTip(icon: "arrow.clockwise", text: "Quit SideLink on your computer, open it again and use a new code")
                        }
                        .padding(12)
                        .background(Color.slDanger.opacity(0.06), in: RoundedRectangle(cornerRadius: 12))
                    } else {
                        Button("It does not work?") {
                            withAnimation { showPairingTroubleshooting = true }
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Color.slDanger)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 24)
            }

            Button {
                advance()
            } label: {
                Text(primaryButtonTitle)
                    .font(.headline)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 6)
            }
            .sidelinkProminentButton()
            .padding(.horizontal, 24)
        }
            .padding(.top, 8)
            .padding(.bottom, 16)
        .background(colorScheme == .dark ? Color.black.opacity(0.82) : Color.white.opacity(0.72))
    }

    private var welcomeStep: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                VStack(alignment: .leading, spacing: 14) {
                    SidelinkSectionIntro(eyebrow: "Welcome", title: "Keep Your Apps Working", subtitle: "SideLink on your computer renews the apps you installed with it, while this device is on the same network.")

                    SidelinkTileRow {
                        SidelinkMetricTile(label: "Free: apps last", value: "7 days")
                        SidelinkMetricTile(label: "Free: per device", value: "3 apps", tint: .slAccent2)
                    }
                }
                .liquidPanel()

                VStack(spacing: 12) {
                    onboardingFeatureRow(icon: "arrow.triangle.2.circlepath", title: "Your computer renews them", message: "Apps signed with a free Apple Account stop opening after 7 days. SideLink on your computer can renew them before that.")
                    onboardingFeatureRow(icon: "square.stack.3d.up", title: "3 Apps per Device", message: "With a free Apple Account a device can hold 3 apps at once, and this SideLink app is one of them.")
                    onboardingFeatureRow(icon: "link", title: "Pair Once", message: "Pair this device with SideLink on your computer one time. After that, Today shows when each app expires and what needs you.")
                }
            }
            .padding(.horizontal, 24)
            .padding(.top, 8)
            .padding(.bottom, 24)
        }
    }

    private var permissionsStep: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                permissionsIntroCard
                permissionSummaryStrip

                permissionCard(
                    title: "Notifications",
                    icon: "bell.badge",
                    description: "SideLink tells you when it asked your computer to renew apps, or could not reach it.",
                    state: permissions.notifications,
                    tint: .slAccent,
                    usesDefaultAccent: true
                ) {
                    Task {
                        await permissions.requestNotificationsIfNeeded()
                        await permissions.refreshStatuses()
                    }
                }

                permissionCard(
                    title: "Local Network",
                    icon: "dot.radiowaves.left.and.right",
                    description: "SideLink needs it to find your computer and talk to it.",
                    state: permissions.localNetwork,
                    tint: .slSuccess
                ) {
                    permissions.requestLocalNetworkIfNeeded(force: true)
                }

                permissionCard(
                    title: "Background Refresh",
                    icon: "clock.arrow.circlepath",
                    description: "This device can ask your computer to renew apps that are due while you do something else.",
                    state: permissions.backgroundRefresh,
                    tint: .slWarning
                ) {
                    permissions.openSystemSettings()
                }
            }
            .padding(.horizontal, 24)
            .padding(.top, 8)
            .padding(.bottom, 24)
        }
    }

    private var permissionsIntroCard: some View {
        SidelinkSectionIntro(eyebrow: "Permissions", title: "What SideLink May Do", subtitle: "SideLink uses these three. You can change them later in Settings.")
            .liquidPanel()
    }

    private var permissionSummaryStrip: some View {
        VStack(spacing: 12) {
            SidelinkTileRow {
                permissionSummaryTile(title: "Notify", state: permissions.notifications)
                permissionSummaryTile(title: "Network", state: permissions.localNetwork)
            }
        }
    }

    private var pairingStep: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                SidelinkSectionIntro(
                    eyebrow: "Pairing",
                    title: "Pair with Your Computer",
                    subtitle: "Open SideLink on your computer. It shows a 6-digit code and a QR code."
                )
                .liquidPanel()
                .padding(.horizontal, 24)

                VStack(alignment: .leading, spacing: 14) {
                    SidelinkSectionIntro(
                        eyebrow: "With the code",
                        title: "Choose Your Computer and Enter Its Code",
                        subtitle: "Computers on your network show up here by themselves."
                    )

                    SidelinkTileRow {
                        SidelinkStatusTile(
                            label: "Computers",
                            value: model.discoveredBackends.isEmpty ? "Looking" : "\(model.discoveredBackends.count) found",
                            detail: model.discoveredBackends.isEmpty ? "On your network" : "Tap yours below",
                            tint: .slAccent2
                        )
                        SidelinkStatusTile(
                            label: "Code",
                            value: "6 digits",
                            detail: "Or scan the QR code below",
                            tint: .slAccent
                        )
                    }

                    if model.discoveredBackends.isEmpty {
                        HStack(spacing: 12) {
                            ProgressView()
                            Text("Looking for your computer…")
                                .foregroundStyle(.secondary)
                        }
                        .padding(18)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .sidelinkInsetPanel()
                    } else {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("Found on Your Network")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)

                            ForEach(model.discoveredBackends) { backend in
                                Button {
                                    model.applyDiscoveredBackend(backend)
                                    pairingFocusTrigger += 1
                                } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: "desktopcomputer")
                                            .foregroundStyle(Color.slAccent)
                                        VStack(alignment: .leading, spacing: 3) {
                                            Text(backend.name)
                                                .font(.subheadline.bold())
                                            Text(backend.url)
                                                .font(.caption)
                                                .foregroundStyle(.secondary)
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                        Image(systemName: model.backendURL == backend.url ? "checkmark.circle.fill" : "arrow.up.left.and.arrow.down.right")
                                            .foregroundStyle(model.backendURL == backend.url ? Color.slSuccess : Color.secondary)
                                    }
                                    .padding(16)
                                    .sidelinkInsetPanel()
                                }
                                .buttonStyle(.plain)
                                .disabled(model.isPairing)
                            }
                        }
                    }

                    TextField("http://your-computer-ip:4010", text: $model.backendURL)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .sidelinkField()
                        .disabled(model.isPairing)

                    PairingCodeEntryView(
                        code: $model.pairingCode,
                        onSubmit: {
                            Task {
                                let didPair = await model.pair()
                                if didPair {
                                    step = .finish
                                }
                            }
                        },
                        isLoading: model.isLoading || model.isPairing,
                        autoFocus: false,
                        focusTrigger: pairingFocusTrigger,
                        showsHeader: false,
                        buttonTitle: "Pair"
                    )
                }
                .padding(22)
                .liquidPanel()
                .padding(.horizontal, 24)

                VStack(alignment: .leading, spacing: 14) {
                    SidelinkSectionIntro(
                        eyebrow: "With the camera",
                        title: "Scan the QR Code",
                        subtitle: "It holds the address of your computer and the code."
                    )

                    PairingPayloadActions(
                        title: "Scan QR Code",
                        subtitle: "Opens the camera.",
                        onScanned: { payload in
                            Task {
                                let didPair = await model.pairUsingPayload(payload)
                                if didPair {
                                    step = .finish
                                }
                            }
                        }
                    )
                    .disabled(model.isPairing)
                }
                .padding(22)
                .liquidPanel()
                .padding(.horizontal, 24)
            }
            .padding(.top, 8)
            .padding(.bottom, 24)
        }
    }

    private var finishStep: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                SidelinkSectionIntro(
                    eyebrow: model.isPaired ? "Paired" : "All Set",
                    title: model.isPaired ? "You're paired." : "You can look around.",
                    subtitle: model.isPaired
                        ? "This device can now show your apps and ask your computer to renew them."
                        : "You can pair later in Settings. Without that, SideLink cannot show or renew your apps."
                )
                .liquidPanel()
                .padding(.horizontal, 24)

                VStack(spacing: 12) {
                    onboardingFeatureRow(icon: "sun.max.fill", title: "Today", message: "What needs you, and when your apps expire.")
                    onboardingFeatureRow(icon: "magnifyingglass", title: "Search", message: "Find an app in Library and in your sources.")
                    onboardingFeatureRow(icon: "checkmark.shield", title: "Installed", message: "The apps SideLink installed, and your app files.")
                    onboardingFeatureRow(icon: "square.stack.3d.up", title: "Sources", message: "Lists of apps you can install.")
                }
                .padding(.horizontal, 24)
            }
            .padding(.top, 16)
            .padding(.bottom, 24)
        }
    }

    private var primaryButtonTitle: String {
        switch step {
        case .welcome:
            return "Continue"
        case .permissions:
            return "Continue"
        case .pairing:
            return model.isPaired ? "Continue" : "Pair Later"
        case .finish:
            return "Open SideLink"
        }
    }

    private func advance() {
        switch step {
        case .welcome:
            step = .permissions
        case .permissions:
            step = .pairing
        case .pairing:
            step = .finish
        case .finish:
            completed = true
        }
    }

    private var onboardingBackground: some View {
        LinearGradient(
            colors: [Color(red: 0.94, green: 0.97, blue: 1.0), Color.white, Color(red: 0.97, green: 0.99, blue: 0.98)],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
        )
        .overlay(alignment: .topTrailing) {
            Circle()
                .fill(Color.slAccent.opacity(0.09))
                .frame(width: 260, height: 260)
                .blur(radius: 16)
                .offset(x: 80, y: -60)
        }
        .overlay(alignment: .bottomLeading) {
            RoundedRectangle(cornerRadius: 120, style: .continuous)
                .fill(Color.slAccent2.opacity(0.08))
                .frame(width: 220, height: 220)
                .rotationEffect(.degrees(30))
                .offset(x: -80, y: 80)
        }
    }

    private func onboardingFeatureRow(icon: String, title: String, message: String) -> some View {
        SidelinkFeatureCard(icon: icon, title: title, message: message)
    }

    private func permissionCard(
        title: String,
        icon: String,
        description: String,
        state: SidelinkPermissionState,
        tint: Color,
        usesDefaultAccent: Bool = false,
        action: (() -> Void)?
    ) -> some View {
        let customButtonTint: Color? = usesDefaultAccent && !state.isGranted
            ? nil
            : (state.isGranted ? .slSuccess : tint)

        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .font(.title3)
                    .foregroundStyle(tint)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.headline)
                    Text(state.statusLabel)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(state.tint)
                }
                Spacer()
                if state.isGranted {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(Color.slSuccess)
                }
            }

            Text(description)
                .font(.subheadline)
                .foregroundStyle(.secondary)

            if let action {
                Button(state.actionLabel) {
                    if state == .denied {
                        permissions.openSystemSettings()
                    } else {
                        action()
                    }
                }
                    .sidelinkProminentButton(customTint: customButtonTint)
                    .disabled(state == .unavailable)
            } else {
                Text(state.actionLabel)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(state.tint)
            }
        }
        .padding(20)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background((colorScheme == .dark ? Color.white.opacity(0.07) : Color.white.opacity(0.95)), in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    }

    private func pairingTip(icon: String, text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(Color.slDanger)
                .frame(width: 18, height: 18)
            Text(text)
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private func permissionSummaryTile(title: String, state: SidelinkPermissionState) -> some View {
        SidelinkStatusTile(label: title, value: state.statusLabel, detail: state.isGranted ? "Ready for use" : nil, tint: state.tint)
    }
}
