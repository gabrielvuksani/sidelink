import SwiftUI

struct CertificatesView: View {
    @ObservedObject var model: HelperViewModel
    @State private var searchText = ""

    private func count(_ health: HelperCertificateDTO.Health...) -> String {
        model.loadState(.certificates).number(filteredCertificates.filter { health.contains($0.health()) }.count)
    }

    private var filteredCertificates: [HelperCertificateDTO] {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !query.isEmpty else { return model.certificates }
        return model.certificates.filter {
            $0.commonName.lowercased().contains(query)
            || $0.serialNumber.lowercased().contains(query)
            || ($0.accountAppleId?.lowercased().contains(query) ?? false)
        }
    }

    var body: some View {
        ZStack {
            SidelinkBackdrop(accent: .slWarning)
                .ignoresSafeArea()

            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    VStack(alignment: .leading, spacing: 18) {
                        SidelinkSectionIntro(
                            eyebrow: "Apple Account",
                            title: "Certificates",
                            subtitle: "The certificates your apps are signed with, and when each one ends."
                        )

                        SidelinkTileRow {
                            SidelinkMetricTile(label: "Valid", value: count(.valid), tint: .slSuccess)
                            SidelinkMetricTile(label: "Ends soon", value: count(.expiring), tint: .slWarning)
                            SidelinkMetricTile(label: "Ended", value: count(.expired, .revoked), tint: .slDanger)
                        }
                        if filteredCertificates.contains(where: { $0.health() == .notSeen }) {
                            Text("Not seen at Apple: \(count(.notSeen))")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(Color.slWarning)
                        }
                    }
                    .liquidPanel()

                    LoadedList(state: model.loadState(.certificates), isEmpty: model.certificates.isEmpty, retry: model.loadCertificates) {
                        if filteredCertificates.isEmpty {
                            NothingHere(icon: "checkmark.shield", title: "No Matching Certificates", text: "Search for something else.")
                                .liquidPanel()
                        }
                        LazyVStack(spacing: 12) {
                            ForEach(filteredCertificates) { cert in
                                VStack(alignment: .leading, spacing: 12) {
                                    HStack(alignment: .top) {
                                        VStack(alignment: .leading, spacing: 4) {
                                            Text(cert.commonName)
                                                .font(.subheadline.bold())
                                            Text(cert.serialNumber)
                                                .font(.caption.monospaced())
                                                .foregroundStyle(.secondary)
                                        }
                                        Spacer()
                                        healthBadge(cert.health())
                                    }

                                    HStack(spacing: 14) {
                                        if let appleId = cert.accountAppleId {
                                            Label(appleId, systemImage: "person.circle")
                                                .font(.caption)
                                                .foregroundStyle(.secondary)
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                        if cert.revokedAt == nil {
                                            Label(SidelinkDateFormatting.formattedDate(cert.expiresAt), systemImage: "calendar")
                                                .font(.caption2)
                                                .foregroundStyle(.secondary)
                                        }
                                    }

                                    // The phone cannot replace one, so it says where that is.
                                    if cert.health() == .notSeen {
                                        Text("On your computer, open SideLink, go to Apple Account and replace it.")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                .liquidPanel()
                            }
                        }
                    } empty: {
                        NothingHere(
                            icon: "checkmark.shield",
                            title: "No Certificates",
                            text: "SideLink makes a certificate when it installs the first app with an Apple Account."
                        )
                        .liquidPanel()
                    }
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 20)
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $searchText, prompt: "Search certificates")
        .refreshable { await model.loadCertificates() }
        .toolbar {
            ToolbarItem(placement: .principal) {
                Text("Certificates")
                    .font(.headline.weight(.semibold))
            }
            ToolbarItem(placement: .primaryAction) {
                Button {
                    Task { await model.loadCertificates() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
            }
        }
        .task { await model.loadCertificates() }
    }

    // MARK: - Helpers

    private func healthBadge(_ health: HelperCertificateDTO.Health) -> some View {
        let color: Color = switch health {
        case .valid: .slSuccess
        case .expiring, .notSeen: .slWarning
        case .expired, .revoked: .slDanger
        }
        return PillBadge(text: health.text, color: color, small: true)
    }

}
