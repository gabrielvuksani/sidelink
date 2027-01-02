import SwiftUI

/// What was sent from here and got no answer, and what the computer says about it now. It stands in the lists of
/// Today and Activity, because nothing about it needs an alert.
struct UnansweredOrdersSection: View {
    @ObservedObject var model: HelperViewModel

    var body: some View {
        if !model.unansweredOrders.isEmpty || !model.orderNews.isEmpty {
            Section {
                ForEach(model.unansweredOrders) { order in
                    let standing = model.standing(of: order)
                    row(order, standing, icon: "questionmark.circle", tint: .slWarning) {
                        if case .waiting = standing {
                            TryAgainButton(title: "Ask Now") { await model.lookForUnansweredOrders() }
                        } else {
                            Button("Done") { model.close(order) }
                        }
                    }
                }
                ForEach(model.orderNews) { news in
                    let standing = model.standing(of: news)
                    row(news.order, standing, icon: standing.isFailure ? "exclamationmark.circle" : "checkmark.circle", tint: standing.isFailure ? .slWarning : .slSuccess) {
                        Button("Open") {
                            model.close(news.order)
                            Task { await model.openDailyOperation(jobId: news.job.id) }
                        }
                        Button("Done") { model.close(news.order) }
                    }
                }
            } header: {
                TodayLedgerSectionHeader(title: "Sent Without an Answer", detail: "Your computer did not say at once whether it got these.")
            }
        }
    }

    private func row(_ order: UnansweredOrder, _ standing: OrderStanding, icon: String, tint: Color, @ViewBuilder buttons: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label {
                VStack(alignment: .leading, spacing: 3) {
                    Text("\(order.work.operation.noun) of \(order.appName)")
                        .font(.subheadline.weight(.semibold))
                    if !order.deviceName.isEmpty {
                        Text("For \(order.deviceName)")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Text(standing.words(for: order))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } icon: {
                Image(systemName: icon)
                    .foregroundStyle(tint)
            }
            .labelStyle(.sidelinkMessage)
            .accessibilityElement(children: .combine)

            SidelinkRow(spacing: 10) { buttons() }
                .buttonStyle(.bordered)
                .controlSize(.small)
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}
