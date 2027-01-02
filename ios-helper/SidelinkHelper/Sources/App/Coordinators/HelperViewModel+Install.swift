import Foundation
import SwiftUI

// MARK: - Install Pipeline

extension HelperViewModel {

    func triggerRefresh(installId: String) async {
        let console = takeConsole()
        guard let identity = await requireCurrentHostAuthority(for: "renew an app") else { return }
        errorMessage = nil
        if let app = installedApps.first(where: { $0.id == installId }) {
            // What is from before sends nobody away. It looks first.
            if app.renewalStop == nil, autoRefreshStates.state(of: app)?.stop != nil { _ = await readRenewals(for: identity) }
            if let whatToDo = whatToDo(app) {
                errorMessage = whatToDo
                return
            }
        }
        await start(order(.renewal(appId: installId), appId: installId, pairingIdentity: identity), console: console, pairingIdentity: identity) { key in
            let receipt = try await api.triggerRefresh(baseURL: identity.baseURL, token: identity.token, installId: installId, idempotencyKey: key)
            let words = receipt.disposition == "already_running"
                ? "This renewal is already running"
                : taskResultText(.refresh, status: receipt.job?.status, outcome: receipt.job?.outcome, reason: receipt.job?.outcomeReason)
            return (receipt.job?.id, words)
        }
    }

    /// Starts something that needs no page of its own, and shows its task when the computer took it.
    private func start(
        _ order: UnansweredOrder,
        console: UInt64,
        pairingIdentity identity: PairingIdentity,
        _ ask: (_ key: String) async throws -> (jobId: String?, words: String)
    ) async {
        await whileBusy {
            do {
                let (jobId, words) = try await sendOnce(order, ask)
                guard isCurrentPairingIdentity(identity) else { return }
                toastMessage = words
                await follow(jobId, console: console, pairingIdentity: identity)
            } catch {
                await notStarted(error, appName: order.appName, mayHaveArrived: !error.isRefusal, console: console, pairingIdentity: identity)
            }
        }
    }

    /// What a press on Install would use now. Nil while something is missing.
    var installTarget: InstallTarget? {
        guard let pairing = currentPairingIdentity(), let account = primaryActiveSigningAccount, let device = selectedDevice else { return nil }
        return InstallTarget(pairing: pairing, accountId: account.id, appleId: account.appleId, deviceUdid: device.id, deviceName: device.name)
    }

    private func isStillChosen(_ target: InstallTarget) -> Bool {
        isCurrentPairingIdentity(target.pairing)
            && primaryActiveSigningAccount?.id == target.accountId
            && selectedDevice?.id == target.deviceUdid
    }

    func startInstall(of ipa: IpaArtifactDTO) async {
        await install(.inLibrary(id: ipa.id), appName: ipa.bundleName, origin: "From Library", action: "install apps")
    }

    func installFromSource(_ app: SourceAppDTO, sourceName: String) async {
        let link = app.primaryDownloadURL
        guard !link.isEmpty else {
            errorMessage = "This source has no download link for the app"
            return
        }
        await install(.link(link), appName: app.name, origin: "From \(sourceName)", action: "install apps from sources")
    }

    private func install(_ file: InstallOrder.AppFile, appName: String, origin: String, action: String) async {
        let target = installTarget
        guard let identity = target?.pairing ?? currentPairingIdentity() else {
            _ = requirePairing(for: action)
            return
        }
        guard !isSendingInstall, await requireCurrentHostAuthority(for: action, identity: identity) != nil else { return }

        guard let target else {
            prepareInstallConsole(title: appName, subtitle: origin)
            lastInstallOrder = nil
            errorMessage = installReadinessMessage ?? Self.installChoiceChanged
            return
        }
        var order = InstallOrder(file: file, appName: appName, origin: origin, target: target)
        if let waiting = unansweredOrders.first(where: order.isSame), case .install(let fileId, _, _, _) = waiting.work {
            // Pressed again before anybody knew whether the first press arrived.
            order.key = waiting.key
            order.fileId = fileId
        } else if let last = lastInstallOrder, last.jobId == nil, last.isSame(as: order) {
            order.fileId = last.fileId
        }
        await send(order)
    }

    /// Sends exactly this order, or nothing when a part of it is gone or was changed meanwhile.
    private func send(_ order: InstallOrder) async {
        guard !isSendingInstall else { return }
        let identity = order.target.pairing
        let console = prepareInstallConsole(title: order.appName, subtitle: order.target.words(after: order.origin))
        lastInstallOrder = order
        let press = UUID()
        installBeingSent = press
        // Another press may be on its way by then.
        func isSent() { if installBeingSent == press { installBeingSent = nil } }
        defer { isSent() }

        await whileBusy {
            var order = order
            var fileId = order.fileId
            do {
                switch order.file {
                case .inLibrary(let id): fileId = id
                case .link(let link) where fileId == nil:
                    fileId = try await api.importIpaFromURL(baseURL: identity.baseURL, token: identity.token, urlString: link).id
                case .link: break
                }
                guard isCurrentPairingIdentity(identity), let fileId else { return }
                order.fileId = fileId
                lastInstallOrder = order
                guard await requireCurrentHostAuthority(for: "install apps", identity: identity) != nil else { return }
                guard isStillChosen(order.target) else {
                    lastInstallOrder = nil
                    errorMessage = Self.installChoiceChanged
                    return
                }
                let receipt = try await sendOnce(order.unanswered(fileId: fileId)) { key in
                    try await api.startInstall(
                        baseURL: identity.baseURL,
                        token: identity.token,
                        ipaId: fileId,
                        accountId: order.target.accountId,
                        deviceUdid: order.target.deviceUdid,
                        idempotencyKey: key
                    )
                }
                guard isCurrentPairingIdentity(identity) else { return }
                order.jobId = receipt.id
                lastInstallOrder = order
                isSent()
                await follow(receipt.id, console: console, pairingIdentity: identity)
            } catch {
                let mayHaveArrived = unansweredOrders.contains { $0.key == order.key }
                if case .link = order.file, !mayHaveArrived, error.isRefusal, isCurrentPairingIdentity(identity) {
                    // The file may be gone from Library, or the link may have a newer one.
                    lastInstallOrder?.fileId = nil
                }
                isSent()
                await notStarted(error, appName: order.appName, mayHaveArrived: mayHaveArrived, console: console, pairingIdentity: identity)
            }
        }
    }

    static let installChoiceChanged =
        "The Apple Account or the device for new installs changed meanwhile, so nothing was installed. Look at both, then press Install again."

    func submitActiveInstall2FA(renderedJob: InstallJobDetailDTO) async {
        guard let capturedIdentity = currentPairingIdentity() else {
            _ = requirePairing(for: "enter a code from Apple")
            return
        }
        guard renderedJob.status == "waiting_2fa" else {
            errorMessage = "Nothing waits for a code now"
            return
        }
        guard let expectedRevision = renderedJob.revision,
              let renderedFingerprint = InstallJobVersionFingerprint(
                  jobId: renderedJob.id,
                  revision: expectedRevision,
                  updatedAt: renderedJob.updatedAt
              )
        else {
            errorMessage = "SideLink could not check this task. Refresh Activity and try again."
            return
        }
        guard let activeInstallJob,
              activeInstallJob.id == renderedJob.id,
              InstallJobVersionFingerprint(job: activeInstallJob) == renderedFingerprint
        else {
            activityAuthoritativeVersions.removeValue(forKey: renderedJob.id)
            errorMessage = "This task changed after you opened it. Refresh Activity and try again."
            return
        }
        let job = renderedJob

        installConsolePresented = true
        errorMessage = nil

        let code = activeInstall2FACode.trimmingCharacters(in: .whitespacesAndNewlines)
        guard code.count == 6 else {
            errorMessage = "Enter the 6-digit code from Apple"
            return
        }
        let selection = captureDailyOperationSelection()
        guard let identity = await requireCurrentHostAuthority(
            for: "enter a code from Apple",
            identity: capturedIdentity
        ) else { return }
        guard selectionStillOwnsFollowUp(
            selection,
            operationJobId: job.id,
            pairingIdentity: identity
        ) else { return }
        guard let presentedJob = presentedInstallJob,
              presentedJob.id == job.id,
              presentedJob.status == "waiting_2fa",
              InstallJobVersionFingerprint(job: presentedJob) == renderedFingerprint
        else {
            activityAuthoritativeVersions.removeValue(forKey: job.id)
            errorMessage = "This task changed after you opened it. Refresh Activity and try again."
            return
        }
        guard requireExactActivityMutationAuthorityIfNeeded(
            jobId: job.id,
            fingerprint: renderedFingerprint,
            action: "send this code"
        ) else { return }
        let suspendedFingerprint = suspendActivityMutation(
            jobId: job.id,
            fingerprint: renderedFingerprint
        )
        var mutationAccepted = false

        do {
            try await api.submitInstallJob2FA(
                baseURL: identity.baseURL,
                token: identity.token,
                jobId: job.id,
                code: code,
                requestId: job.codeRequest?.requestId,
                expectedRevision: expectedRevision,
                expectedUpdatedAt: job.updatedAt
            )
            guard isCurrentPairingIdentity(identity) else { return }
            mutationAccepted = true
            markActivityMutationAccepted(jobId: job.id, fingerprint: suspendedFingerprint)
            if selectionStillOwnsFollowUp(
                selection,
                operationJobId: job.id,
                pairingIdentity: identity
            ) {
                forgetInstallCode()
            }
            let authorityRead = beginActivityDetailAuthorityRead(jobId: job.id)
            let updated = try await api.getInstallJob(
                baseURL: identity.baseURL,
                token: identity.token,
                jobId: job.id
            )
            guard isCurrentPairingIdentity(identity) else { return }
            guard let renderedJob = publishActivityDetailAuthority(
                updated,
                readToken: authorityRead
            ) else { return }
            guard selectionStillOwnsFollowUp(
                selection,
                operationJobId: job.id,
                pairingIdentity: identity
            ) else {
                return
            }
            let hasNewLogs = await refreshActiveInstallLogs(jobId: updated.id, pairingIdentity: identity)
            guard selectionStillOwnsFollowUp(
                selection,
                operationJobId: job.id,
                pairingIdentity: identity
            ) else { return }
            let resolved = applyInstallSnapshot(renderedJob, hasNewLogs: hasNewLogs, pairingIdentity: identity)
            if resolved.status == "running" || resolved.status == "queued" {
                beginPollingInstallJob(jobId: resolved.id, pairingIdentity: identity)
            }
        } catch HelperAPIError.commandRejected(let statusCode, let rejectionCode, let message) {
            guard isCurrentPairingIdentity(identity) else { return }
            if !mutationAccepted {
                if statusCode == 408 {
                    markActivityMutationOutcomeUnknown(
                        jobId: job.id,
                        fingerprint: suspendedFingerprint
                    )
                } else if statusCode == 404
                    || rejectionCode == "JOB_VERSION_MISMATCH"
                    || rejectionCode == "JOB_NOT_FOUND" {
                    invalidateActivityMutationAfterStaleRejection(
                        jobId: job.id,
                        fingerprint: suspendedFingerprint
                    )
                } else {
                    restoreActivityMutationAfterRequestFailure(
                        jobId: job.id,
                        fingerprint: suspendedFingerprint
                    )
                }
            }
            guard selectionStillOwnsFollowUp(
                selection,
                operationJobId: job.id,
                pairingIdentity: identity
            ) else { return }
            errorMessage = statusCode == 408
                ? "The code may have reached your computer, so SideLink does not send it again until this task changes."
                : message
        } catch {
            if handleAuthorityLossIfUnauthorized(
                error,
                pairingIdentity: identity,
                message: "Pair again to enter the code."
            ) {
                return
            }
            guard isCurrentPairingIdentity(identity) else { return }
            if !mutationAccepted {
                markActivityMutationOutcomeUnknown(
                    jobId: job.id,
                    fingerprint: suspendedFingerprint
                )
            }
            guard selectionStillOwnsFollowUp(
                selection,
                operationJobId: job.id,
                pairingIdentity: identity
            ) else { return }
            errorMessage = mutationAccepted
                ? "Your computer got the code. SideLink could not check yet how it went."
                : "The code may have reached your computer, so SideLink does not send it again until this task changes."
        }
    }

    /// A lost answer repeats the same request. After a known failure or a refusal this is a new one.
    func retryLastInstall() async {
        guard let retry = installRetry, var order = lastInstallOrder else {
            errorMessage = retryUnavailableReason ?? "This install is not over yet, so nothing was started."
            return
        }
        guard !isSendingInstall, await requireCurrentHostAuthority(for: "try this again", identity: order.target.pairing) != nil else { return }
        // Something else came first.
        guard !isSendingInstall, installRetry == retry, lastInstallOrder?.key == order.key else { return }
        if retry == .newOrder {
            order.key = UUID().uuidString
            order.jobId = nil
            order.fileId = lastInstallOrder?.fileId
        }
        await send(order)
    }

    func openInstallConsole() {
        installConsoleAllowsNextDismissal = false
        installConsoleAutoPresentationSuppressed = false
        installConsolePresented = true
    }

    func requestInstallConsoleClose() {
        installConsoleAllowsNextDismissal = true
        dismissInstallConsole()
    }

    func handleInstallConsoleDismissAttempt() {
        if installConsoleAllowsNextDismissal {
            installConsoleAllowsNextDismissal = false
            installConsolePresented = false
            return
        }

        if installConsoleRequiresPersistentPresentation {
            installConsolePresented = true
            return
        }

        dismissInstallConsole()
    }

    func dismissInstallConsole() {
        if let activeInstallJob, isInstallJobInFlight(activeInstallJob) {
            installConsoleAutoPresentationSuppressed = true
        }
        if selectedActivityReceiptJobId != nil {
            clearActivityReceiptSelection()
        }
        // The person has read it there.
        errorMessage = nil
        installConsolePresented = false
    }

    func refreshAllApps() async {
        guard let identity = await requireCurrentHostAuthority(for: "renew your apps") else { return }

        errorMessage = nil

        let turn = UUID()
        busy.insert(turn)
        defer { busy.remove(turn) }

        do {
            let result = try await api.refreshAll(baseURL: identity.baseURL, token: identity.token)
            guard isCurrentPairingIdentity(identity) else { return }
            var outcomes = ["\(result.triggered) renewal\(result.triggered == 1 ? "" : "s") queued on your computer"]
            if let alreadyRunning = result.alreadyRunning, alreadyRunning > 0 {
                outcomes.append("\(alreadyRunning) already running")
            }
            if let needsReview = result.needsReview {
                if needsReview > 0 {
                    outcomes.append("\(needsReview) need\(needsReview == 1 ? "s" : "") you first")
                }
            } else if result.skipped > 0 {
                outcomes.append("\(result.skipped) skipped")
            }
            if !result.errors.isEmpty {
                outcomes.append("\(result.errors.count) did not start")
            }
            toastMessage = outcomes.joined(separator: "; ")
            await refreshAll(pairingIdentity: identity)
        } catch {
            guard isCurrentPairingIdentity(identity) else { return }
            if !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) {
                errorMessage = error.localizedDescription
            }
        }
    }

    func deactivateInstalledApp(_ appId: String) async {
        guard let identity = await requireCurrentHostAuthority(for: "deactivate an app") else { return }

        errorMessage = nil

        let turn = UUID()
        busy.insert(turn)
        defer { busy.remove(turn) }

        do {
            _ = try await api.deactivateInstalledApp(
                baseURL: identity.baseURL,
                token: identity.token,
                appId: appId
            )
            guard isCurrentPairingIdentity(identity) else { return }
            toastMessage = "App deactivated"
            await refreshAll(pairingIdentity: identity)
        } catch {
            guard isCurrentPairingIdentity(identity) else { return }
            if !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) {
                errorMessage = error.localizedDescription
            }
        }
    }

    func reactivateInstalledApp(_ appId: String) async {
        let console = takeConsole()
        guard let identity = await requireCurrentHostAuthority(for: "reactivate an app") else { return }
        errorMessage = nil
        if let app = installedApps.first(where: { $0.id == appId }), app.renewalStop == .installAgain {
            errorMessage = app.instruction(for: .installAgain)
            return
        }
        await start(order(.reactivation(appId: appId), appId: appId, pairingIdentity: identity), console: console, pairingIdentity: identity) { key in
            let receipt = try await api.reactivateInstalledApp(baseURL: identity.baseURL, token: identity.token, appId: appId, idempotencyKey: key)
            return (receipt.id, taskResultText(.reactivation, status: receipt.status, outcome: receipt.outcome, reason: receipt.outcomeReason))
        }
    }

    func deleteInstalledApp(_ appId: String) async {
        guard let identity = await requireCurrentHostAuthority(for: "stop tracking an app") else { return }

        errorMessage = nil

        let turn = UUID()
        busy.insert(turn)
        defer { busy.remove(turn) }

        do {
            try await api.deleteInstalledApp(
                baseURL: identity.baseURL,
                token: identity.token,
                appId: appId
            )
            guard isCurrentPairingIdentity(identity) else { return }
            readings.apps.change { $0.removeAll { $0.id == appId } }
            toastMessage = "SideLink no longer tracks this app"
            await refreshAll(pairingIdentity: identity)
        } catch {
            guard isCurrentPairingIdentity(identity) else { return }
            if !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) {
                errorMessage = error.localizedDescription
            }
        }
    }

    // MARK: - Install Pipeline (Internal Helpers)

    /// What was typed is for one code, and only for that.
    func forgetInstallCode(because news: String? = nil) {
        activeInstall2FACode = ""
        installCodeNews = news
    }

    @discardableResult
    func prepareInstallConsole(title: String, subtitle: String) -> UInt64 {
        invalidateDailyOperationSelection()
        clearActivityReceiptSelection()
        installConsoleTitle = title
        installConsoleSubtitle = subtitle
        installConsolePresentationJobId = nil
        expectedInstallJobId = nil
        selectedOperationJobId = nil
        hasPendingInstallPresentation = true
        installConsoleAutoPresentationSuppressed = false
        installConsolePresented = true
        forgetInstallCode()
        errorMessage = nil
        return takeConsole()
    }

    func inferredInstallName(for job: InstallJobDetailDTO) -> String {
        job.title
    }

    func inferredInstallSubtitle(for job: InstallJobDetailDTO) -> String {
        job.detail
    }

    func observeAcceptedInstallJob(
        jobId: String,
        pairingIdentity providedIdentity: PairingIdentity? = nil
    ) async {
        guard let identity = providedIdentity ?? currentPairingIdentity(),
              isCurrentPairingIdentity(identity)
        else { return }
        expectedInstallJobId = jobId
        let console = dailyOperationSelectionGeneration
        let authorityRead = beginActivityDetailAuthorityRead(jobId: jobId)

        do {
            let job = try await api.getInstallJob(
                baseURL: identity.baseURL,
                token: identity.token,
                jobId: jobId
            )
            guard isCurrentPairingIdentity(identity) else { return }
            guard let renderedJob = publishActivityDetailAuthority(
                job,
                readToken: authorityRead
            ), stillHasConsole(console) else { return }
            let hasNewLogs = await refreshActiveInstallLogs(jobId: jobId, pairingIdentity: identity)
            guard isCurrentPairingIdentity(identity), stillHasConsole(console) else { return }
            let resolved = applyInstallSnapshot(renderedJob, hasNewLogs: hasNewLogs, pairingIdentity: identity)
            guard resolved.id == jobId else { return }

            if isInstallJobInFlight(resolved) && !installConsoleAutoPresentationSuppressed {
                installConsolePresented = true
            }
            if isInstallJobInFlight(resolved) {
                beginPollingInstallJob(jobId: jobId, pairingIdentity: identity)
            }
        } catch HelperAPIError.unauthorized {
            guard isCurrentPairingIdentity(identity) else { return }
            losePairingAuthority(
                pairingIdentity: identity,
                message: "SideLink cannot see this any more. Pair again."
            )
        } catch HelperAPIError.notFound(let message) {
            guard isCurrentPairingIdentity(identity) else { return }
            _ = invalidateActivityDetailAuthority(jobId: jobId, readToken: authorityRead)
            readings[taskLog: jobId].missed(message, since: authorityRead.generation)
            if stillHasConsole(console) { errorMessage = message }
        } catch {
            guard isCurrentPairingIdentity(identity) else { return }
            finishActivityDetailAuthorityReadFailure(
                jobId: jobId,
                readToken: authorityRead
            )
            guard stillHasConsole(console) else { return }
            beginPollingInstallJob(jobId: jobId, pairingIdentity: identity)
        }
    }

    func refreshLatestInstallJob(pairingIdentity providedIdentity: PairingIdentity? = nil) async {
        guard let identity = providedIdentity ?? currentPairingIdentity(),
              isCurrentPairingIdentity(identity)
        else { return }
        let authorityReadGeneration = beginActivityListAuthorityRead()

        do {
            let jobs = try await api.listInstallJobs(baseURL: identity.baseURL, token: identity.token)
            guard isCurrentPairingIdentity(identity) else { return }
            mergeOperationJobs(jobs, answerNumber: authorityReadGeneration)
            publishActivityListAuthority(jobs, readGeneration: authorityReadGeneration)
            let candidate: InstallJobDetailDTO?
            if let expectedInstallJobId {
                candidate = jobs.first(where: { $0.id == expectedInstallJobId })
            } else if hasPendingInstallPresentation {
                candidate = nil
            } else if let selectedOperationJobId {
                candidate = jobs.first(where: { $0.id == selectedOperationJobId })
            } else if let activeJobId = activeInstallJob?.id {
                candidate = jobs.first(where: { $0.id == activeJobId })
            } else {
                candidate = InstallJobSnapshotOrdering.newest(in: jobs.filter(isInstallJobInFlight))
            }

            guard let latest = candidate else {
                if activeInstallJob == nil {
                    installConsoleAutoPresentationSuppressed = false
                }
                return
            }
            let isCurrentJob = activeInstallJob?.id == latest.id
            let matchesExpectedReceipt = expectedInstallJobId == latest.id
            let matchesExplicitSelection = selectedOperationJobId == latest.id
            guard matchesExpectedReceipt
                    || matchesExplicitSelection
                    || isCurrentJob
                    || InstallJobSnapshotOrdering.shouldAccept(current: activeInstallJob, incoming: latest)
            else {
                return
            }

            let selection = captureDailyOperationSelection()
            let hasNewLogs = await refreshActiveInstallLogs(jobId: latest.id, pairingIdentity: identity)
            guard selectionStillOwnsFollowUp(
                selection,
                operationJobId: latest.id,
                pairingIdentity: identity
            ) else { return }
            let renderedJob = operationJobsById[latest.id] ?? latest
            let resolved = applyInstallSnapshot(renderedJob, hasNewLogs: hasNewLogs, pairingIdentity: identity)
            guard resolved.id == latest.id else {
                return
            }
            if isInstallJobInFlight(resolved) && !installConsoleAutoPresentationSuppressed {
                installConsolePresented = true
            }
            if isInstallJobInFlight(resolved) {
                beginPollingInstallJob(jobId: resolved.id, pairingIdentity: identity)
            }
        } catch {
            guard isCurrentPairingIdentity(identity) else { return }
            _ = handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity)
        }
    }

    func beginPollingInstallJob(jobId: String, pairingIdentity identity: PairingIdentity) {
        guard isCurrentPairingIdentity(identity) else { return }
        if activeJobPollingJobId == jobId, activeJobPollingTask != nil {
            return
        }

        activeJobPollingTask?.cancel()
        let generation = UUID()
        activeJobPollingJobId = jobId
        activeJobPollingGeneration = generation
        activeJobPollingTask = Task { [weak self] in
            // Re-weaken `self` per iteration so a dismissed view model can be
            // deallocated mid-poll rather than kept alive by the strong
            // capture the old `guard let self` created.
            let startedAt = Date()
            var consecutiveFailures = 0
            while !Task.isCancelled {
                guard let self else { return }
                guard self.activeJobPollingJobId == jobId,
                      self.activeJobPollingGeneration == generation,
                      self.isCurrentPairingIdentity(identity)
                else {
                    return
                }
                if Date().timeIntervalSince(startedAt) > Self.installPollingTimeout {
                    self.finishPollingInstallJob(
                        jobId: jobId,
                        generation: generation,
                        pairingIdentity: identity,
                        message: "SideLink stopped looking after 20 minutes. Your computer may still be working on it. Refresh to see."
                    )
                    return
                }
                let authorityRead = self.beginActivityDetailAuthorityRead(jobId: jobId)
                do {
                    let job = try await self.api.getInstallJob(
                        baseURL: identity.baseURL,
                        token: identity.token,
                        jobId: jobId
                    )
                    guard !Task.isCancelled,
                          self.activeJobPollingJobId == jobId,
                          self.activeJobPollingGeneration == generation,
                          self.isCurrentPairingIdentity(identity)
                    else {
                        return
                    }
                    guard let renderedJob = self.publishActivityDetailAuthority(
                        job,
                        readToken: authorityRead
                    ) else {
                        try await Task.sleep(nanoseconds: 1_500_000_000)
                        continue
                    }
                    let hasNewLogs = await self.refreshActiveInstallLogs(jobId: job.id, pairingIdentity: identity)
                    guard !Task.isCancelled,
                          self.activeJobPollingJobId == jobId,
                          self.activeJobPollingGeneration == generation,
                          self.isCurrentPairingIdentity(identity)
                    else {
                        return
                    }

                    let resolved = self.applyInstallSnapshot(
                        renderedJob,
                        hasNewLogs: hasNewLogs,
                        pairingIdentity: identity
                    )
                    if self.installConsoleTitle.isEmpty {
                        self.installConsoleTitle = self.inferredInstallName(for: resolved)
                    }
                    if self.installConsoleSubtitle.isEmpty {
                        self.installConsoleSubtitle = self.inferredInstallSubtitle(for: resolved)
                    }
                    guard resolved.id == jobId else { return }
                    consecutiveFailures = 0
                    if resolved.status == "completed" || resolved.status == "failed" {
                        self.finishPollingInstallJob(
                            jobId: jobId,
                            generation: generation,
                            pairingIdentity: identity
                        )
                        return
                    }
                } catch HelperAPIError.unauthorized {
                    guard self.isCurrentPairingIdentity(identity) else { return }
                    self.losePairingAuthority(
                        pairingIdentity: identity,
                        message: "SideLink cannot see this any more. Pair again."
                    )
                    return
                } catch HelperAPIError.notFound(let message) {
                    guard self.isCurrentPairingIdentity(identity) else { return }
                    _ = self.invalidateActivityDetailAuthority(
                        jobId: jobId,
                        readToken: authorityRead
                    )
                    self.readings[taskLog: jobId].missed(message, since: authorityRead.generation)
                    self.finishPollingInstallJob(
                        jobId: jobId,
                        generation: generation,
                        pairingIdentity: identity,
                        message: message
                    )
                    return
                } catch {
                    if Task.isCancelled || !self.isCurrentPairingIdentity(identity) { return }
                    self.finishActivityDetailAuthorityReadFailure(
                        jobId: jobId,
                        readToken: authorityRead
                    )
                    self.readings[taskLog: jobId].missed(error.localizedDescription, since: authorityRead.generation)
                    consecutiveFailures += 1
                }

                let delaySeconds = consecutiveFailures == 0
                    ? 1.5
                    : min(1.5 * pow(2.0, Double(consecutiveFailures - 1)), 10.0)
                do {
                    try await Task.sleep(nanoseconds: UInt64(delaySeconds * 1_000_000_000))
                } catch {
                    return
                }
            }
        }
    }

    func finishPollingInstallJob(
        jobId: String,
        generation: UUID,
        pairingIdentity identity: PairingIdentity,
        message: String? = nil
    ) {
        guard activeJobPollingJobId == jobId,
              activeJobPollingGeneration == generation,
              isCurrentPairingIdentity(identity)
        else {
            return
        }
        activeJobPollingTask = nil
        activeJobPollingJobId = nil
        activeJobPollingGeneration = nil
        // Nobody pressed anything now, so it does not take the place of what is there.
        errorMessage = errorMessage ?? message
    }

    func refreshActiveInstallLogs(
        jobId: String,
        pairingIdentity providedIdentity: PairingIdentity? = nil,
        policy: APIClient.RequestPolicy = .resilient
    ) async -> Bool {
        guard let identity = providedIdentity ?? currentPairingIdentity() else { return false }
        let end = await read(\.[taskLog: jobId], for: identity) {
            let lines = try await api.getInstallJobLogs(baseURL: identity.baseURL, token: identity.token, jobId: jobId, policy: policy)
            return InstallJobLogOrdering.merge(persisted: lines, live: [], jobId: jobId, limit: Self.maxInstallLogEntries)
        }
        return end == .arrived
    }

    func reloadPresentedLog() async {
        guard let job = presentedInstallJob, await refreshActiveInstallLogs(jobId: job.id), presentedInstallJob?.id == job.id else { return }
        applyInstallSnapshot(presentedInstallJob ?? job, hasNewLogs: true)
    }

    func isInstallJobInFlight(_ job: InstallJobDetailDTO) -> Bool {
        job.status == "queued" || job.status == "running" || job.status == "waiting_2fa"
    }

    @discardableResult
    func applyInstallSnapshot(
        _ job: InstallJobDetailDTO,
        hasNewLogs: Bool = false,
        pairingIdentity providedIdentity: PairingIdentity? = nil
    ) -> InstallJobDetailDTO {
        if let providedIdentity, !isCurrentPairingIdentity(providedIdentity) {
            return activeInstallJob ?? job
        }
        mergeOperationJobs([job])
        let previous = activeInstallJob
        let replacesCurrentJob = previous?.id != job.id
        let matchesExpectedReceipt = expectedInstallJobId == job.id
        let matchesExplicitSelection = selectedOperationJobId == job.id
        if replacesCurrentJob,
           (hasPendingInstallPresentation || expectedInstallJobId != nil),
           !matchesExpectedReceipt,
           !matchesExplicitSelection {
            return previous ?? job
        }

        let acceptsSnapshot = (replacesCurrentJob && (matchesExpectedReceipt || matchesExplicitSelection))
            || InstallJobSnapshotOrdering.shouldAccept(current: previous, incoming: job)
        guard acceptsSnapshot || (previous?.id == job.id && hasNewLogs) else {
            return previous ?? job
        }

        let authoritativeJob = acceptsSnapshot ? job : previous ?? job

        var resolved = reconcileInstallJob(authoritativeJob, logs: readings[taskLog: authoritativeJob.id].value)
        // What was typed goes with the code it was typed for.
        if let previous, previous.status == "waiting_2fa", previous.id != resolved.id || resolved.status != "waiting_2fa" { forgetInstallCode() }
        if let previous, previous.id == resolved.id, let before = previous.codeRequest {
            // While Apple wants a pause the computer names no code, and the same one may still be good after it.
            if resolved.status == "waiting_2fa", resolved.codeRequest == nil { resolved.codeRequest = before }
            // Somebody has asked for a new code elsewhere, or has signed in with this one.
            if resolved.codeRequest != before {
                forgetInstallCode(because: resolved.codeRequest?.news(after: before))
                // What became of the code before is still not known, and another one may be sent all the same.
                activityMutationSuspensions[resolved.id] = nil
            }
        }
        activeInstallJob = resolved
        mergeOperationJobs([resolved])

        if expectedInstallJobId == resolved.id {
            expectedInstallJobId = nil
            selectedOperationJobId = resolved.id
            hasPendingInstallPresentation = false
        }

        if previous?.id != resolved.id {
            let replacesPriorPresentation = previous.map { installConsolePresentationJobId == $0.id } ?? false
            if replacesPriorPresentation || installConsoleTitle.isEmpty {
                installConsoleTitle = inferredInstallName(for: resolved)
            }
            if replacesPriorPresentation || installConsoleSubtitle.isEmpty {
                installConsoleSubtitle = inferredInstallSubtitle(for: resolved)
            }
            installConsolePresentationJobId = resolved.id
        } else if installConsolePresentationJobId == nil && !hasPendingInstallPresentation {
            if installConsoleTitle.isEmpty {
                installConsoleTitle = inferredInstallName(for: resolved)
            }
            if installConsoleSubtitle.isEmpty {
                installConsoleSubtitle = inferredInstallSubtitle(for: resolved)
            }
            installConsolePresentationJobId = resolved.id
        }

        if previous?.id == resolved.id,
           previous?.status != resolved.status,
           (resolved.status == "completed" || resolved.status == "failed") {
            installConsoleAutoPresentationSuppressed = false
            if !installConsolePresented {
                if resolved.status == "completed" {
                    toastMessage = resolved.outcome == "not_needed"
                        ? taskResultText(resolved.operationKind, status: resolved.status, outcome: resolved.outcome, reason: resolved.outcomeReason)
                        : "Completed: \(installConsoleResolvedTitle)"
                } else {
                    let failureMessage = resolved.error.map(SidelinkLogRedaction.sanitize)
                    toastMessage = failureMessage.map { "\(resolved.operationKind.noun) failed: \($0)" }
                        ?? "\(resolved.operationKind.noun) failed"
                }
            }

            if let identity = providedIdentity ?? currentPairingIdentity() {
                Task {
                    await refreshAllSilently(pairingIdentity: identity)
                }
            }
        }

        return resolved
    }

    func reconcileInstallJob(_ job: InstallJobDetailDTO, logs: [InstallJobLogDTO]) -> InstallJobDetailDTO {
        let failedStep = job.steps.first(where: { $0.status == "failed" })
        let existingError = job.error?.trimmingCharacters(in: .whitespacesAndNewlines)
        let logError = latestInstallFailureMessage(from: logs)
        let effectiveError = ((existingError?.isEmpty == false) ? existingError.map(SidelinkLogRedaction.sanitize) : nil)
            ?? logError.map(SidelinkLogRedaction.sanitize)

        let shouldSynthesizeFailure = job.status != "failed"
            && (failedStep != nil || ((job.status == "queued" || job.status == "running") && effectiveError != nil))

        guard shouldSynthesizeFailure else {
            return job
        }

        let resolvedSteps = job.steps.map { step in
            guard failedStep == nil,
                  step.name == job.currentStep,
                  step.status == "running"
            else {
                return step
            }

            return PipelineStepDTO(
                name: step.name,
                status: "failed",
                startedAt: step.startedAt,
                completedAt: logs.last?.at ?? step.completedAt,
                note: step.note
            )
        }

        var failed = InstallJobDetailDTO(
            id: job.id,
            title: job.title,
            detail: job.detail,
            operation: job.operation,
            status: "failed",
            currentStep: job.currentStep,
            steps: resolvedSteps,
            revision: job.revision,
            createdAt: job.createdAt,
            updatedAt: logs.last?.at ?? job.updatedAt,
            eligibleCommands: [],
            error: effectiveError,
            outcome: job.outcome,
            outcomeReason: job.outcomeReason
        )
        failed.answerNumber = job.answerNumber
        return failed
    }

    func latestInstallFailureMessage(from logs: [InstallJobLogDTO]) -> String? {
        for entry in logs.reversed() where entry.level.lowercased() == "error" {
            let message = entry.message.trimmingCharacters(in: .whitespacesAndNewlines)
            if message.isEmpty {
                continue
            }

            if let range = message.range(of: " - ", options: .backwards) {
                let suffix = String(message[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !suffix.isEmpty {
                    return suffix
                }
            }

            return SidelinkLogRedaction.sanitize(message)
        }

        return nil
    }
}
