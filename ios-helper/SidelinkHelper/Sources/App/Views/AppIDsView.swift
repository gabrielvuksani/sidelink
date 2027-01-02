import SwiftUI

struct AppIDsView: View {
    @ObservedObject var model: HelperViewModel
    @State private var searchText = ""
    @State private var deleteConfirmation: DestructiveConfirmation?

    private var state: LoadState { model.loadState(.appIds) }

    private var trackedAccounts: Int {
        Set(model.appIds.compactMap { $0.accountAppleId }.filter { !$0.isEmpty }).count
    }

    private var filteredAppIds: [HelperAppIdDTO] {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !query.isEmpty else { return model.appIds }
        return model.appIds.filter {
            $0.bundleId.lowercased().contains(query)
            || $0.name.lowercased().contains(query)
            || $0.originalBundleId.lowercased().contains(query)
            || ($0.accountAppleId?.lowercased().contains(query) ?? false)
        }
    }

    var body: some View {
        ZStack {
            SidelinkBackdrop(accent: .slAccent2)
                .ignoresSafeArea()

            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    VStack(alignment: .leading, spacing: 18) {
                        SidelinkSectionIntro(
                            eyebrow: "Apple Account",
                            title: "App IDs",
                            subtitle: "Apple gives each app, and each extension in it, an App ID. See which app uses each one, and delete those that none uses."
                        )

                        SidelinkTileRow {
                            SidelinkMetricTile(label: "Total", value: state.number(model.appIds.count))
                            SidelinkMetricTile(label: "Shown", value: state.number(filteredAppIds.count), tint: .slAccent2)
                            // A longer word is cut off beside the other two.
                            SidelinkMetricTile(label: "Accounts", value: state.number(trackedAccounts), tint: .slWarning)
                        }
                    }
                    .liquidPanel()

                    if !model.appIdUsage.isEmpty {
                        VStack(alignment: .leading, spacing: 14) {
                            SidelinkSectionIntro(
                                eyebrow: "Limit",
                                title: "New App IDs This Week",
                                subtitle: "What SideLink made in the last 7 days. Apple counts too, and Apple decides."
                            )

                            VStack(spacing: 12) {
                                ForEach(model.appIdUsage) { usage in
                                    HStack(spacing: 14) {
                                        if let limit = usage.weeklyLimit {
                                            SlotGaugeRing(
                                                used: usage.weeklyCreated,
                                                total: limit,
                                                size: 52
                                            )
                                        }

                                        VStack(alignment: .leading, spacing: 4) {
                                            AddressText(usage.appleId)
                                                .font(.subheadline.bold())
                                            Text(usage.weeklyLimit.map { "New this week: \(usage.weeklyCreated) of \($0)" } ?? "New this week: \(usage.weeklyCreated)")
                                                .font(.caption.monospacedDigit())
                                                .foregroundStyle(.secondary)
                                        }
                                        Spacer()
                                    }
                                    .sidelinkInsetPanel()
                                }
                            }
                        }
                        .liquidPanel()
                    }

                    LoadedList(state: state, isEmpty: model.appIds.isEmpty, retry: model.loadAppIds) {
                        if filteredAppIds.isEmpty {
                            NothingHere(icon: "app.badge.checkmark", title: "No Matching App IDs", text: "Search for something else.")
                                .liquidPanel()
                        }
                        LazyVStack(spacing: 12) {
                            ForEach(filteredAppIds) { appId in
                                VStack(alignment: .leading, spacing: 12) {
                                    HStack(alignment: .top) {
                                        VStack(alignment: .leading, spacing: 4) {
                                            Text(appId.name)
                                                .font(.subheadline.bold())
                                            Text(appId.bundleId)
                                                .font(.caption.monospaced())
                                                .foregroundStyle(.secondary)
                                        }
                                        Spacer()
                                        PillBadge(
                                            text: appId.originalBundleId == appId.bundleId ? "Original" : "Changed",
                                            color: appId.originalBundleId == appId.bundleId ? .slSuccess : .slAccent,
                                            small: true
                                        )
                                    }

                                    if appId.originalBundleId != appId.bundleId {
                                        HStack(spacing: 6) {
                                            Image(systemName: "arrow.right")
                                                .font(.caption2)
                                                .foregroundStyle(.secondary)
                                            Text(appId.originalBundleId)
                                                .font(.caption2.monospaced())
                                                .foregroundStyle(.secondary)
                                        }
                                    }

                                    HStack(spacing: 14) {
                                        if let appleId = appId.accountAppleId {
                                            Label(appleId, systemImage: "person.circle")
                                                .font(.caption)
                                                .foregroundStyle(.secondary)
                                                .lineLimit(1)
                                        } else if let teamName = appId.teamName {
                                            Label(teamName, systemImage: "building.2")
                                                .font(.caption)
                                                .foregroundStyle(.secondary)
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                        Text(SidelinkDateFormatting.relativeDate(appId.createdAt))
                                            .font(.caption2)
                                            .foregroundStyle(Color.slMuted)
                                    }

                                    if let app = appId.usedBy {
                                        Text("Used by \(app)")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    } else {
                                        Button(role: .destructive) {
                                            SidelinkHaptics.impact(.light)
                                            deleteConfirmation = DestructiveConfirmation(
                                                title: "Delete App ID",
                                                message: "Remove \(appId.name) (\(appId.bundleId))? This cannot be undone.",
                                                buttonLabel: "Delete"
                                            ) {
                                                Task { await model.deleteAppId(appId.id) }
                                            }
                                        } label: {
                                            Label("Delete App ID", systemImage: "trash")
                                                .font(.caption.bold())
                                                .frame(maxWidth: .infinity)
                                        }
                                        .buttonStyle(.bordered)
                                        .tint(.slDanger)
                                        .controlSize(.small)
                                    }
                                }
                                .liquidPanel()
                            }
                        }
                    } empty: {
                        NothingHere(icon: "app.badge.checkmark", title: "No App IDs", text: "Install an app and App IDs will appear here automatically.")
                            .liquidPanel()
                    }
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 20)
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $searchText, prompt: "Search App IDs")
        .refreshable { await model.loadAppIds() }
        .toolbar {
            ToolbarItem(placement: .principal) {
                Text("App IDs")
                    .font(.headline.weight(.semibold))
            }
            ToolbarItem(placement: .primaryAction) {
                CheckAppIDsWithAppleButton(model: model)
            }
        }
        .task { await model.loadAppIds() }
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
/// The only place that makes the computer ask Apple for its list. Apple may answer with a code request,
/// so opening or refreshing a screen must not do it.
struct CheckAppIDsWithAppleButton: View {
    @ObservedObject var model: HelperViewModel
    @State private var isChecking = false

    var body: some View {
        Button {
            Task {
                isChecking = true
                await model.checkAppIdsWithApple()
                isChecking = false
            }
        } label: {
            if isChecking {
                ProgressView()
                    .controlSize(.small)
                    .accessibilityLabel("Checking with Apple")
            } else {
                Text("Check with Apple")
            }
        }
        .disabled(isChecking || !model.isPaired)
    }
}
