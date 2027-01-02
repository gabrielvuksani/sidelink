import SwiftUI

/// The computer's setting for automatic renewal. It counts for the computer and every paired phone.
struct AutomaticRenewalCard: View {
    @ObservedObject var model: HelperViewModel
    @Binding var askEveryMinutes: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            SidelinkSectionIntro(
                eyebrow: "Renewals",
                title: "Automatic Renewal",
                subtitle: "This counts for your computer and all paired devices. With it off, apps stop opening when they expire, unless you renew them yourself."
            )

            if let isOn = model.automaticRenewal {
                Toggle(isOn: Binding(
                    get: { isOn },
                    set: { wanted in Task { await model.setAutomaticRenewal(wanted) } }
                )) {
                    Label("Renew Apps Automatically", systemImage: "arrow.triangle.2.circlepath")
                }
                .disabled(model.automaticRenewalDoubt != nil)
            }

            if let refusal = model.automaticRenewalRefusal {
                Label(refusal, systemImage: "exclamationmark.triangle")
                    .font(.footnote)
                    .foregroundStyle(Color.slDanger)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let doubt = model.automaticRenewalDoubt {
                VStack(alignment: .leading, spacing: 4) {
                    if model.automaticRenewal != nil {
                        Label(doubt.label, systemImage: isOnItsWay ? "arrow.up.circle" : "exclamationmark.circle")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Color.slWarning)
                    }
                    Text(doubt.words)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityElement(children: .combine)
            }

            if model.automaticRenewal == true {
                if let interval = model.config?.schedulerCheckIntervalMs {
                    Text("Your computer looks for due apps every \(interval / 60_000) min.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                // An older computer is asked for nothing by itself.
                if model.computer != .tooOld { askInterval }
            }
        }
        .liquidPanel()
    }

    private var isOnItsWay: Bool {
        [.commandSubmitting, .commandAccepted].contains(model.automaticRenewalState)
    }

    private var askInterval: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("This device asks for a renewal too, at most every \(askEveryMinutes) min, also when SideLink is not open here.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Slider(
                value: Binding(get: { Double(askEveryMinutes) }, set: { askEveryMinutes = Int($0) }),
                in: 15...180,
                step: 15
            ) {
                Text("How often this device asks")
            }
            .tint(.slAccent)
            .accessibilityValue("\(askEveryMinutes) minutes")
        }
        .onChange(of: askEveryMinutes) { _, _ in
            BackgroundRefreshCoordinator.shared.scheduleAppRefresh()
        }
    }
}
