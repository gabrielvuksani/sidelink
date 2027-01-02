import SwiftUI

/// Names everything that goes with an Apple Account. It can be a long list, so this is a sheet and no alert.
struct AccountRemovalSheet: View {
    let removal: AccountRemoval
    let remove: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section {
                    AddressText(removal.message)
                }
                Section {
                    ForEach(removal.losses, id: \.self) { loss in
                        Label {
                            Text(loss)
                        } icon: {
                            Image(systemName: "minus.circle")
                                .foregroundStyle(Color.slDanger)
                        }
                        .labelStyle(.sidelinkMessage)
                    }
                } header: {
                    Text("Deleted for Good")
                        .foregroundStyle(Color.slMuted)
                }
                Section {
                    Button(role: .destructive) {
                        dismiss()
                        remove()
                    } label: {
                        Text("Remove Apple Account")
                            .frame(maxWidth: .infinity)
                    }
                }
            }
            .navigationTitle("Remove Apple Account")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}
