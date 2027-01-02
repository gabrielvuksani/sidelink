import SwiftUI

/// A list, or why there is none. Only this says that a list is empty, and only after a read that worked.
struct LoadedList<Rows: View, Empty: View>: View {
    let state: LoadState
    let isEmpty: Bool
    /// In a card or a row of a list it needs no background of its own.
    var isInCard = false
    let retry: () async -> Void
    @ViewBuilder let rows: Rows
    @ViewBuilder let empty: Empty

    var body: some View {
        if !isEmpty {
            if let problem = state.problem {
                MayBeOutOfDate(text: state.isKnown ? "This may be out of date. \(problem)" : "Not everything loaded. \(problem)", retry: retry)
            }
            rows
        } else if let problem = state.problem {
            if isInCard {
                NotLoaded(problem: problem, retry: retry)
            } else {
                NotLoaded(problem: problem, retry: retry)
                    .sidelinkInsetPanel()
            }
        } else if state == .loading {
            VStack(spacing: 10) {
                SkeletonRow()
                SkeletonRow()
            }
            .accessibilityElement()
            .accessibilityLabel("Loading")
        } else {
            empty
        }
    }
}

/// In the place of a list that did not load.
struct NotLoaded: View {
    let problem: String
    let retry: () async -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label {
                VStack(alignment: .leading, spacing: 3) {
                    Text("This Did Not Load")
                        .font(.subheadline.weight(.semibold))
                    Text(problem)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            } icon: {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(Color.slWarning)
            }
            .labelStyle(.sidelinkMessage)
            .accessibilityElement(children: .combine)

            TryAgainButton(retry: retry)
                .buttonStyle(.bordered)
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Above rows from an earlier read, or when some are missing.
struct MayBeOutOfDate: View {
    let text: String
    let retry: () async -> Void

    var body: some View {
        SidelinkRow(spacing: 10) {
            Label {
                Text(text)
            } icon: {
                Image(systemName: "clock.badge.exclamationmark")
                    .foregroundStyle(Color.slWarning)
            }
            .labelStyle(.sidelinkMessage)
            .accessibilityElement(children: .combine)
            TryAgainButton(retry: retry)
                .buttonStyle(.bordered)
                .controlSize(.small)
        }
        .font(.caption)
        .fixedSize(horizontal: false, vertical: true)
    }
}

struct TryAgainButton: View {
    var title = "Try Again"
    let retry: () async -> Void
    @State private var isRetrying = false

    var body: some View {
        Button {
            Task {
                isRetrying = true
                await retry()
                isRetrying = false
            }
        } label: {
            if isRetrying {
                ProgressView()
                    .controlSize(.small)
                    .accessibilityLabel("Trying again")
            } else {
                Text(title)
            }
        }
        .disabled(isRetrying)
    }
}

/// What an empty list says, or a search without a match.
struct NothingHere: View {
    let icon: String
    let title: String
    let text: String

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: icon)
                .font(.system(size: 36))
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            Text(title)
                .font(.headline)
            Text(text)
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
    }
}
