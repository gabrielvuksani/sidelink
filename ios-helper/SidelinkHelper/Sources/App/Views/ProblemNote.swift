import SwiftUI

/// What went wrong, above the screen where it was pressed. It stands outside the part that scrolls,
/// so it is in sight wherever the button was.
struct ProblemNote: View {
    let text: String?
    let close: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            if let text {
                HStack(alignment: .center, spacing: 12) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(Color.slDanger)
                        .accessibilityHidden(true)
                    Text(text)
                        .font(.subheadline)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.vertical, 12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button(action: close) {
                        Image(systemName: "xmark")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Close This Message")
                }
                .padding(.leading, 20)
                .padding(.trailing, 8)
                .background(Color.slDanger.opacity(0.14), ignoresSafeAreaEdges: [.top, .horizontal])
                .background(Color(uiColor: .systemBackground), ignoresSafeAreaEdges: [.top, .horizontal])
            }
        }
        // Any larger, and a long message leaves nothing of the screen it is about.
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
        .onChange(of: text, initial: true) { _, text in
            if let text { AccessibilityNotification.Announcement(text).post() }
        }
    }
}

extension View {
    /// For a sheet that has no place of its own for a message. It covers the note of the main screen.
    func showsProblems(of model: HelperViewModel) -> some View {
        VStack(spacing: 0) {
            ProblemNote(text: model.errorMessage) { model.errorMessage = nil }
            self
        }
    }

    /// Where a sheet is opened. A message from before does not belong in it, and what went wrong in it
    /// is over when the person closes it.
    func keepsProblems(of model: HelperViewModel) -> some View {
        onAppear { model.errorMessage = nil }
            .onDisappear {
                // An import goes on in the install sheet, and so does what went wrong with it.
                if !model.installConsolePresented { model.errorMessage = nil }
            }
    }
}
