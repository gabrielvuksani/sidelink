import SwiftUI

/// The small word beside a step. The sign before the step is green or red, and these words have to be read.
func installStepWordColor(_ status: String) -> Color {
    switch status {
    case "running": return .slAccent
    case "failed": return Color(uiColor: .label)
    default: return .slMuted
    }
}

struct InstallProgressView: View {
    let job: InstallJobDetailDTO
    let logs: [InstallJobLogDTO]
    @Binding var twoFACode: String
    var onSubmitTwoFA: () -> Void
    var isSubmitting: Bool
    var codeNews: String? = nil
    var commandDisabledReason: String? = nil
    var showsVerboseLogs: Bool = true
    @State private var showVerboseLogs = true

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Steps")
                        .font(.headline)
                }
                Spacer()
                Text(job.statusText)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(statusTone.color)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(statusTone.color.opacity(0.12), in: .badge)
            }

            if job.status == "waiting_2fa" {
                VStack(alignment: .leading, spacing: 12) {
                    Label("Apple wants a code", systemImage: "lock.shield.fill")
                        .font(.headline)
                        .foregroundStyle(.orange)
                    Text(job.detail)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    if let codeNews {
                        Text(codeNews)
                            .font(.caption.weight(.semibold))
                    }
                    TextField("6-digit code", text: $twoFACode)
                        .accessibilityLabel("Code from Apple")
                        .keyboardType(.numberPad)
                        .textContentType(.oneTimeCode)
                        .font(.system(.title3, design: .monospaced).weight(.semibold))
                        .sidelinkField()
                        .disabled(commandDisabledReason != nil)
                    Button {
                        onSubmitTwoFA()
                    } label: {
                        Label("Submit Code", systemImage: "checkmark.circle")
                            .frame(maxWidth: .infinity)
                    }
                    .sidelinkProminentButton()
                    .disabled(twoFACode.count != 6 || isSubmitting || commandDisabledReason != nil)
                    .accessibilityHint(commandDisabledReason ?? "Sends this code to your computer.")
                    if let commandDisabledReason {
                        Label(commandDisabledReason, systemImage: "clock.badge.exclamationmark")
                            .labelStyle(.sidelinkMessage)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .accessibilityElement(children: .combine)
                    }
                }
                .padding(16)
                .background(Color.orange.opacity(0.10), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            }

            ForEach(job.steps) { step in
                HStack(alignment: .top, spacing: 10) {
                    stepIcon(for: step.status)
                        .sidelinkIconColumn()
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 10) {
                            Text(installStepLabel(step.name))
                                .font(.subheadline)
                                .foregroundStyle(step.status == "pending" ? Color.slMuted : .primary)
                            Spacer()
                            Text(installStepStateLabel(step.status, jobStatus: job.status))
                                .font(.caption)
                                .foregroundStyle(installStepWordColor(step.status))
                        }
                        if let note = step.note {
                            Text(note)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .padding(.vertical, 2)
            }

            if job.status == "completed", job.operationKind == .install {
                VStack(alignment: .leading, spacing: 8) {
                    Label("If the App Does Not Open", systemImage: "person.badge.shield.checkmark")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.orange)
                    Text("The first time, your device may ask you to verify the app. Open **Settings → General → VPN & Device Management**, choose your Apple Account and tap **Trust**.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            }

            if showsVerboseLogs && !logs.isEmpty {
                DisclosureGroup(isExpanded: $showVerboseLogs) {
                    InstallVerboseLogConsole(logs: logs, state: .loaded, maxHeight: 210)
                } label: {
                    Label("Log", systemImage: "terminal")
                }
                .padding(.top, 6)
            }
        }
        .liquidPanel()
    }

    @ViewBuilder
    private func stepIcon(for status: String) -> some View {
        switch status {
        case "completed":
            Image(systemName: "checkmark.circle.fill")
                .foregroundStyle(.green)
        case "running":
            ProgressView()
                .controlSize(.small)
        case "failed":
            Image(systemName: "xmark.circle.fill")
                .foregroundStyle(.red)
        case "skipped":
            Image(systemName: "forward.fill")
                .foregroundStyle(.secondary)
        default:
            Image(systemName: "circle")
                .foregroundStyle(.secondary.opacity(0.4))
        }
    }

    private var statusTone: TodayLedgerTone {
        installStatusTone(job.status, outcome: job.outcome)
    }
}

struct InstallVerboseLogConsole: View {
    let logs: [InstallJobLogDTO]
    let state: LoadState
    let maxHeight: CGFloat
    var retry: () async -> Void = {}

    private var visibleLogs: ArraySlice<InstallJobLogDTO> {
        logs.suffix(220)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let problem = state.problem {
                MayBeOutOfDate(text: logs.isEmpty ? "The log did not load. \(problem)" : "The log may be out of date. \(problem)", retry: retry)
            }
            if !logs.isEmpty || state.problem == nil {
                console
            }
        }
    }

    private var console: some View {
        ScrollViewReader { proxy in
            ScrollView {
                if logs.isEmpty {
                    Text(state == .loaded ? "Nothing in the log yet." : "Loading the log…")
                        .font(.system(size: 11, weight: .regular, design: .monospaced))
                        .foregroundStyle(Color(red: 0.62, green: 0.67, blue: 0.74))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(8)
                } else {
                    LazyVStack(alignment: .leading, spacing: 6) {
                        if logs.count > visibleLogs.count {
                            Text("The last \(visibleLogs.count) of \(logs.count) lines.")
                                .font(.system(size: 11, weight: .regular, design: .monospaced))
                                .foregroundStyle(Color(red: 0.62, green: 0.67, blue: 0.74))
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }

                        ForEach(visibleLogs) { line in
                            Text(logLine(line))
                                .font(.system(size: 11, weight: .regular, design: .monospaced))
                                .foregroundStyle(logColor(line.level))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .id(line.id)
                        }
                    }
                    .padding(8)
                }
            }
            .frame(maxHeight: maxHeight)
            .frame(height: maxHeight)
            .background(Color.black.opacity(0.85), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .onChange(of: logs.count) { _, _ in
                guard let last = logs.last else { return }
                withAnimation(.easeOut(duration: 0.18)) {
                    proxy.scrollTo(last.id, anchor: .bottom)
                }
            }
            .onAppear {
                guard let last = logs.last else { return }
                proxy.scrollTo(last.id, anchor: .bottom)
            }
        }
    }

    private func logLine(_ line: InstallJobLogDTO) -> String {
        let time = SidelinkDateFormatting.timeOfDay(line.at)
        let sanitizedMessage = SidelinkLogRedaction.sanitize(line.message)
        if let step = line.step {
            return "[\(time)] [\(installStepLabel(step))] \(sanitizedMessage)"
        }
        return "[\(time)] \(sanitizedMessage)"
    }

    private func logColor(_ level: String) -> Color {
        switch level.lowercased() {
        case "error": return Color(red: 1, green: 0.45, blue: 0.45)
        case "warn": return Color(red: 1, green: 0.78, blue: 0.35)
        case "debug": return Color(red: 0.62, green: 0.67, blue: 0.74)
        default: return Color(red: 0.86, green: 0.93, blue: 1)
        }
    }
}
