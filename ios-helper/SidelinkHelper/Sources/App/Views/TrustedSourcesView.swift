import SwiftUI

struct TrustedSourcesView: View {
    @ObservedObject var model: HelperViewModel
    @State private var searchText = ""
    @State private var addingSourceID: String?

    private var state: LoadState { model.loadState(.trustedSources) }

    private var filteredSources: [TrustedSourceDTO] {
        model.trustedSources.filter { source in
            guard !searchText.isEmpty else {
                return true
            }

            let query = searchText.lowercased()
            return source.name.lowercased().contains(query)
                || source.url.lowercased().contains(query)
                || (source.description?.lowercased().contains(query) ?? false)
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Trusted Sources")
                        .font(.title3.bold())
                    Text("Sources SideLink suggests.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)

                    SidelinkTileRow {
                        statCard(title: "Available", value: state.number(model.trustedSources.count), tint: .slAccent)
                        statCard(title: "Shown", value: state.number(filteredSources.count), tint: .slAccent2)
                    }
                }
                .sidelinkCard()

                LoadedList(state: state, isEmpty: model.trustedSources.isEmpty, retry: model.refreshTrustedSources) {
                    if filteredSources.isEmpty {
                        NothingHere(icon: "square.stack.3d.up.slash", title: "No Matching Trusted Sources", text: "Search for something else.")
                            .sidelinkCard()
                    }
                    LazyVStack(spacing: 12) {
                        ForEach(filteredSources) { source in
                            VStack(alignment: .leading, spacing: 12) {
                                HStack(alignment: .top, spacing: 12) {
                                    SidelinkAsyncImage(url: source.iconURL, size: 52)

                                    VStack(alignment: .leading, spacing: 6) {
                                        Text(source.name)
                                            .font(.headline)
                                        if let description = source.description, !description.isEmpty {
                                            Text(description)
                                                .font(.footnote)
                                                .foregroundStyle(.secondary)
                                        }
                                    }
                                    Spacer(minLength: 0)
                                }

                                Text(source.url)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(.secondary)
                                    .textSelection(.enabled)

                                Button {
                                    addingSourceID = source.id
                                    Task {
                                        await model.addTrustedSource(source)
                                        addingSourceID = nil
                                    }
                                } label: {
                                    Label(addingSourceID == source.id ? "Adding..." : "Add Source", systemImage: "plus.circle.fill")
                                        .frame(maxWidth: .infinity)
                                }
                                .buttonStyle(.sidelink)
                                .disabled(addingSourceID != nil)
                            }
                            .sidelinkCard()
                        }
                    }
                } empty: {
                    NothingHere(icon: "square.stack.3d.up.slash", title: "No Trusted Sources", text: "Pull down to look again.")
                        .sidelinkCard()
                }
            }
            .padding()
        }
        .navigationTitle("Trusted Sources")
        .searchable(text: $searchText, prompt: "Search trusted sources")
        .refreshable {
            await model.refreshTrustedSources()
        }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    Task { await model.refreshTrustedSources() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
            }
        }
        .task { await model.refreshTrustedSources() }
    }

    private func statCard(title: String, value: String, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(value)
                .font(.headline.bold())
                .foregroundStyle(tint)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(tint.opacity(0.1), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}