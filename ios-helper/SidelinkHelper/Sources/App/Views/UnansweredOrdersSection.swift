import SwiftUI

/// What was sent from here and got no answer, and what the computer says about it now. It stands in the lists of
/// Today and Activity, because nothing about it needs an alert.
struct UnansweredOrdersSection: View {
    @ObservedObject var model: HelperViewModel

    var body: some View {
        if !model.unansweredOrders.isEmpty || !model.orderNews.isEmpty {
            Section {
                ForEach(model.unansweredOrders) { order in
                    row(
                        order,
                        icon: "questionmark.circle",
                        tint: .slWarning,
                        words: model.ordersCannotBeFound
                            ? "SideLink on your computer is too old to say whether it got this. Look in Activity before you start it again."
                            : "Your computer has not said whether it got this. SideLink asks when it answers again."
                    ) {
                        if model.ordersCannotBeFound {
                            Button("Done") { model.close(order) }
                        } else {
                            TryAgainButton(title: "Ask Now") { await model.lookForUnansweredOrders() }
                        }
                    }
                }
                ForEach(model.orderNews) { news in
                    if let job = news.job {
                        row(news.order, icon: "checkmark.circle", tint: .slSuccess, words: "Your computer got this. \(result(job)).") {
                            Button("Open") {
                                model.close(news.order)
                                Task { await model.openDailyOperation(jobId: job.id) }
                            }
                            Button("Done") { model.close(news.order) }
                        }
                    } else {
                        row(news.order, icon: "xmark.circle", tint: .slMuted, words: "This did not reach your computer, so nothing was started.") {
                            Button("Done") { model.close(news.order) }
                        }
                    }
                }
            } header: {
                TodayLedgerSectionHeader(title: "Sent Without an Answer", detail: "Your computer did not say at once whether it got these.")
            }
        }
    }

    private func result(_ job: InstallJobDetailDTO) -> String {
        ["completed", "failed"].contains(job.status)
            ? taskResultText(job.operationKind, status: job.status, outcome: job.outcome, reason: job.outcomeReason)
            : job.statusText
    }

    private func row(_ order: UnansweredOrder, icon: String, tint: Color, words: String, @ViewBuilder buttons: () -> some View) -> some View {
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
                    Text(words)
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
