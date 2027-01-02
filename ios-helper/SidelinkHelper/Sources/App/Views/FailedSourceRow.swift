import SwiftUI

/// A source whose apps did not load, with its address and the way out.
struct FailedSourceRow: View {
    let source: FailedSource
    let retry: () async -> Void
    /// Nil for the one that comes with SideLink.
    let remove: (() async -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label {
                VStack(alignment: .leading, spacing: 3) {
                    if let name = source.name {
                        Text(name)
                            .font(.subheadline.weight(.semibold))
                    }
                    AddressText(source.url)
                        .font(source.name == nil ? .subheadline.weight(.semibold) : .footnote)
                    Text(source.problem)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            } icon: {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(Color.slWarning)
            }
            .labelStyle(.sidelinkMessage)
            .accessibilityElement(children: .combine)

            SidelinkRow(spacing: 10) {
                TryAgainButton(retry: retry)
                    .buttonStyle(.bordered)
                if let remove {
                    Button("Remove", role: .destructive) { Task { await remove() } }
                        .buttonStyle(.bordered)
                }
            }
            .controlSize(.small)
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
