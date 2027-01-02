import SwiftUI

struct LogsView: View {
    @ObservedObject var model: HelperViewModel
    @State private var selectedLevel = ""
    @State private var searchText = ""

    private var state: LoadState { model.loadState(.logs) }

    /// The computer sends only the chosen level. What this device wrote itself is of every level.
    private var logsOfLevel: [HelperLogEntryDTO] {
        model.visibleLogs.filter { selectedLevel.isEmpty || $0.level == selectedLevel }
    }

    private var filteredLogs: [HelperLogEntryDTO] {
        logsOfLevel.filter { entry in
            guard !searchText.isEmpty else {
                return true
            }

            let query = searchText.lowercased()
            return entry.message.lowercased().contains(query)
                || entry.code.lowercased().contains(query)
                || entry.level.lowercased().contains(query)
        }
    }

    var body: some View {
        ZStack {
            SidelinkBackdrop(accent: .slAccent)
                .ignoresSafeArea()

            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    VStack(alignment: .leading, spacing: 18) {
                        SidelinkSectionIntro(
                            eyebrow: "Logs",
                            title: "What SideLink Did",
                            subtitle: "They help to find out why something failed."
                        )

                        SidelinkTileRow {
                            SidelinkMetricTile(label: "Total", value: state.number(logsOfLevel.count))
                            SidelinkMetricTile(label: "Warnings", value: count(for: "warn"), tint: .slWarning)
                            SidelinkMetricTile(label: "Errors", value: count(for: "error"), tint: .slDanger)
                        }
                    }
                    .liquidPanel()

                    VStack(alignment: .leading, spacing: 14) {
                        SidelinkSectionIntro(
                            eyebrow: "Filter",
                            title: "Level",
                            subtitle: "Choose which messages you see."
                        )

                        Picker("Level", selection: $selectedLevel) {
                            Text("All Levels").tag("")
                            Text("Info").tag("info")
                            Text("Warnings").tag("warn")
                            Text("Errors").tag("error")
                            Text("Details").tag("debug")
                        }
                        // Five words do not fit side by side, and segments do not grow with the text.
                        .labelsHidden()
                        .pickerStyle(.menu)
                    }
                    .liquidPanel()

                    LoadedList(state: state, isEmpty: logsOfLevel.isEmpty, retry: load) {
                        if filteredLogs.isEmpty {
                            NothingHere(icon: "text.magnifyingglass", title: "No Matching Logs", text: "Search for something else, or show all levels.")
                                .liquidPanel()
                        }
                        LazyVStack(spacing: 12) {
                            ForEach(filteredLogs) { entry in
                                VStack(alignment: .leading, spacing: 12) {
                                    HStack(alignment: .top) {
                                        PillBadge(text: entry.levelText, color: color(for: entry.level), small: true)
                                        Spacer()
                                        Text(relativeDate(entry.at))
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }

                                    Text(entry.message)
                                        .font(.subheadline)
                                        .foregroundStyle(.primary)

                                    HStack(spacing: 8) {
                                        Image(systemName: icon(for: entry.level))
                                            .foregroundStyle(color(for: entry.level))
                                        Text(entry.code)
                                            .font(.caption.monospaced())
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .liquidPanel()
                            }
                        }
                    } empty: {
                        if selectedLevel.isEmpty {
                            NothingHere(icon: "text.magnifyingglass", title: "No Logs Yet", text: "Lines show up here when SideLink does something.")
                                .liquidPanel()
                        } else {
                            NothingHere(icon: "text.magnifyingglass", title: "No Matching Logs", text: "Show all levels to see more.")
                                .liquidPanel()
                        }
                    }
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 20)
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $searchText, prompt: "Search logs")
        .refreshable { await load() }
        .toolbar {
            ToolbarItem(placement: .principal) {
                Text("Logs")
                    .font(.headline.weight(.semibold))
            }
            ToolbarItem(placement: .primaryAction) {
                Button {
                    Task { await load() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
            }
        }
        .task { await load() }
        .onChange(of: selectedLevel) { _, _ in
            model.showLogs(of: chosenLevel)
            Task { await load() }
        }
    }

    /// Of a level that is not chosen nobody knows how many there are.
    private func count(for level: String) -> String {
        guard selectedLevel.isEmpty || selectedLevel == level else { return LoadState.unknownNumber }
        return state.number(logsOfLevel.filter { $0.level == level }.count)
    }

    private func load() async {
        await model.loadHelperLogs(level: chosenLevel)
    }

    private var chosenLevel: String? { selectedLevel.isEmpty ? nil : selectedLevel }

    private func color(for level: String) -> Color {
        switch level {
        case "warn": return .slWarning
        case "error": return .slDanger
        case "debug": return .slMuted
        default: return .slAccent
        }
    }

    private func icon(for level: String) -> String {
        switch level {
        case "warn": return "exclamationmark.triangle.fill"
        case "error": return "xmark.octagon.fill"
        case "debug": return "ladybug.fill"
        default: return "info.circle.fill"
        }
    }

    private func relativeDate(_ iso: String) -> String {
        SidelinkDateFormatting.relativeDate(iso)
    }
}