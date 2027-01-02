import Foundation

extension HelperViewModel {
    @discardableResult
    func refreshDailyOperations(pairingIdentity providedIdentity: PairingIdentity? = nil) async -> Bool {
        guard let identity = providedIdentity ?? currentPairingIdentity(),
              isCurrentPairingIdentity(identity)
        else {
            expireDailyOperationsAuthority(
                message: dailyOperations == nil ? nil : "Pair again to update Today."
            )
            return false
        }
        let request = nextDailyOperationsRefreshIdentity(pairingIdentity: identity)

        do {
            let snapshot = try await api.fetchDailyOperations(
                baseURL: request.identity.baseURL,
                token: request.identity.token
            )
            guard isCurrentDailyOperationsRefresh(
                generation: request.generation,
                pairingIdentity: request.identity
            ) else {
                return false
            }
            guard snapshot.schemaVersion == 1 else {
                hostReachable = false
                dailyOperationsError = "Update SideLink on this device to see Today."
                expireDailyOperationsAuthority(message: dailyOperationsError)
                return false
            }
            let syncedAt = authorityNow()
            dailyOperations = snapshot
            dailyOperationsError = nil
            dailyOperationsLastSyncedAt = syncedAt
            hostReachable = true
            hostLastReachedAt = syncedAt
            publishCurrentDailyOperationsAuthority(syncedAt: syncedAt)
            return true
        } catch HelperAPIError.unauthorized {
            losePairingAuthority(pairingIdentity: request.identity)
            return false
        } catch {
            guard isCurrentDailyOperationsRefresh(
                generation: request.generation,
                pairingIdentity: request.identity
            ) else {
                return false
            }
            hostReachable = false
            expireDailyOperationsAuthority(
                message: "SideLink could not reach your computer. This is what it knew last."
            )
            return false
        }
    }

    /// `answerNumber` belongs to what the computer has just sent. What is only shown again keeps its own.
    func mergeOperationJobs(_ received: [InstallJobDetailDTO], answerNumber: UInt64? = nil) {
        let jobs = received.map { job in
            var job = job
            job.answerNumber = answerNumber ?? job.answerNumber
            return job
        }
        let selectedReceipt = selectedActivityReceiptJobId.flatMap { selectedJobId in
            InstallJobRevisionCollection.merging(
                current: operationJobsById[selectedJobId].map { [selectedJobId: $0] } ?? [:],
                incoming: jobs.filter { $0.id == selectedJobId }
            )[selectedJobId]
        }
        operationJobsById = InstallJobRevisionCollection.boundedMerging(
            current: operationJobsById,
            incoming: jobs,
            limit: Self.maxOperationReceipts
        )
        if let selectedReceipt {
            operationJobsById[selectedReceipt.id] = selectedReceipt
        }
        let retainedJobIds = Set(operationJobsById.keys)
        activityAuthoritativeVersions = activityAuthoritativeVersions.filter {
            retainedJobIds.contains($0.key)
        }
        if activityAuthorityReadGenerationsByJob.count > Self.maxOperationReceipts * 2 {
            var retainedAuthorityJobIds = retainedJobIds
            retainedAuthorityJobIds.formUnion(activityMutationSuspensions.keys)
            if let selectedActivityReceiptJobId {
                retainedAuthorityJobIds.insert(selectedActivityReceiptJobId)
            }
            if let activityReceiptValidationJobId {
                retainedAuthorityJobIds.insert(activityReceiptValidationJobId)
            }
            activityAuthorityReadGenerationsByJob = activityAuthorityReadGenerationsByJob.filter {
                retainedAuthorityJobIds.contains($0.key)
            }
        }
    }

    func beginActivityListAuthorityRead() -> UInt64 {
        ReadClock.tick()
    }

    func beginActivityDetailAuthorityRead(
        jobId: String,
        purpose: ActivityAuthorityReadPurpose = .background
    ) -> ActivityAuthorityReadToken {
        let token = ActivityAuthorityReadToken(
            jobId: jobId,
            generation: ReadClock.tick(),
            purpose: purpose
        )
        activityAuthorityReadGenerationsByJob[jobId] = token.generation
        if purpose == .invalidation {
            activityAuthoritativeVersions.removeValue(forKey: jobId)
            if selectedActivityReceiptJobId == jobId {
                activityReceiptValidationJobId = jobId
            }
        }
        return token
    }

    func isCurrentActivityDetailAuthorityRead(_ token: ActivityAuthorityReadToken) -> Bool {
        activityAuthorityReadGenerationsByJob[token.jobId] == token.generation
    }

    func publishActivityListAuthority(
        _ jobs: [InstallJobDetailDTO],
        readGeneration: UInt64
    ) {
        let listedJobs = InstallJobRevisionCollection.boundedMerging(
            current: [:],
            incoming: jobs,
            limit: Self.maxOperationReceipts
        )
        let retainedJobIds = Set(operationJobsById.keys)
        var publishedJobIds = Set<String>()
        var nextAuthority = activityAuthoritativeVersions.filter { jobId, _ in
            guard retainedJobIds.contains(jobId) else { return false }
            return (activityAuthorityReadGenerationsByJob[jobId] ?? 0) > readGeneration
        }
        for job in listedJobs.values {
            guard retainedJobIds.contains(job.id),
                  (activityAuthorityReadGenerationsByJob[job.id] ?? 0) <= readGeneration
            else { continue }
            activityAuthorityReadGenerationsByJob[job.id] = readGeneration
            nextAuthority[job.id] = InstallJobVersionFingerprint(job: job)
            publishedJobIds.insert(job.id)
            if selectedActivityReceiptJobId == job.id,
               activityReceiptValidationJobId == job.id {
                activityReceiptValidationJobId = nil
            }
        }
        activityAuthoritativeVersions = nextAuthority

        var resolvedSuspensionJobIds: [String] = []
        for (jobId, suspension) in activityMutationSuspensions {
            guard publishedJobIds.contains(jobId),
                  let listedJob = listedJobs[jobId],
                  let renderedJob = operationJobsById[jobId]
            else { continue }
            let listedFingerprint = InstallJobVersionFingerprint(job: listedJob)
            let renderedFingerprint = InstallJobVersionFingerprint(job: renderedJob)
            if listedFingerprint == renderedFingerprint,
               listedFingerprint != suspension.fingerprint {
                resolvedSuspensionJobIds.append(jobId)
            }
        }
        for jobId in resolvedSuspensionJobIds {
            activityMutationSuspensions.removeValue(forKey: jobId)
        }
    }

    @discardableResult
    func publishActivityDetailAuthority(
        _ job: InstallJobDetailDTO,
        readToken: ActivityAuthorityReadToken
    ) -> InstallJobDetailDTO? {
        guard readToken.jobId == job.id,
              isCurrentActivityDetailAuthorityRead(readToken)
        else { return nil }

        mergeOperationJobs([job], answerNumber: readToken.generation)
        var retainedJobIds = Set(operationJobsById.keys)
        if let selectedActivityReceiptJobId {
            retainedJobIds.insert(selectedActivityReceiptJobId)
        }
        activityAuthoritativeVersions = activityAuthoritativeVersions.filter {
            retainedJobIds.contains($0.key)
        }
        let returnedFingerprint = InstallJobVersionFingerprint(job: job)
        activityAuthoritativeVersions[job.id] = returnedFingerprint
        if let suspension = activityMutationSuspensions[job.id],
           let renderedJob = operationJobsById[job.id] {
            let renderedFingerprint = InstallJobVersionFingerprint(job: renderedJob)
            if returnedFingerprint == renderedFingerprint,
               returnedFingerprint != suspension.fingerprint {
                activityMutationSuspensions.removeValue(forKey: job.id)
            }
        }
        if selectedActivityReceiptJobId == job.id,
           activityReceiptValidationJobId == job.id {
            activityReceiptValidationJobId = nil
        }
        return operationJobsById[job.id]
    }

    func beginActivityReceiptSelection(jobId: String) -> ActivityAuthorityReadToken {
        if let previousJobId = selectedActivityReceiptJobId,
           previousJobId != jobId {
            activityAuthorityReadGenerationsByJob[previousJobId] = ReadClock.tick()
        }
        selectedActivityReceiptJobId = jobId
        activityReceiptValidationJobId = jobId
        activityAuthoritativeVersions.removeValue(forKey: jobId)
        return beginActivityDetailAuthorityRead(jobId: jobId, purpose: .receiptSelection)
    }

    func finishActivityReceiptValidationFailure(
        jobId: String,
        readToken: ActivityAuthorityReadToken
    ) {
        guard readToken.jobId == jobId,
              selectedActivityReceiptJobId == jobId,
              activityReceiptValidationJobId == jobId,
              isCurrentActivityDetailAuthorityRead(readToken)
        else { return }
        activityReceiptValidationJobId = nil
        activityAuthoritativeVersions.removeValue(forKey: jobId)
        activityAuthorityReadGenerationsByJob[jobId] = ReadClock.tick()
    }

    func finishActivityDetailAuthorityReadFailure(
        jobId: String,
        readToken: ActivityAuthorityReadToken
    ) {
        guard readToken.jobId == jobId,
              isCurrentActivityDetailAuthorityRead(readToken),
              readToken.purpose == .invalidation || activityReceiptValidationJobId == jobId
        else { return }
        activityAuthoritativeVersions.removeValue(forKey: jobId)
        if activityReceiptValidationJobId == jobId {
            activityReceiptValidationJobId = nil
        }
        activityAuthorityReadGenerationsByJob[jobId] = ReadClock.tick()
    }

    @discardableResult
    func invalidateActivityDetailAuthority(
        jobId: String,
        readToken: ActivityAuthorityReadToken
    ) -> Bool {
        guard readToken.jobId == jobId,
              isCurrentActivityDetailAuthorityRead(readToken)
        else { return false }
        activityAuthoritativeVersions.removeValue(forKey: jobId)
        if activityReceiptValidationJobId == jobId {
            activityReceiptValidationJobId = nil
        }
        activityAuthorityReadGenerationsByJob[jobId] = ReadClock.tick()
        return true
    }

    func clearActivityReceiptSelection() {
        if let selectedActivityReceiptJobId {
            activityAuthorityReadGenerationsByJob[selectedActivityReceiptJobId] = ReadClock.tick()
            if selectedOperationJobId == selectedActivityReceiptJobId {
                selectedOperationJobId = nil
            }
        }
        dailyOperationSelectionGeneration &+= 1
        selectedActivityReceiptJobId = nil
        activityReceiptValidationJobId = nil
    }

    func requireExactActivityMutationAuthorityIfNeeded(
        jobId: String,
        fingerprint: InstallJobVersionFingerprint,
        action: String
    ) -> Bool {
        if let reason = jobCommandsUnavailableReason {
            errorMessage = reason
            return false
        }
        if let suspension = activityMutationSuspensions[jobId],
           suspension.fingerprint == fingerprint {
            switch suspension.disposition {
            case .submitting:
                errorMessage = "SideLink is already sending this. It does not send it twice."
            case .accepted:
                errorMessage = "Your computer has your last request. You can do more here when this task changes."
            case .outcomeUnknown:
                errorMessage = "Your last request may have reached your computer, so it is not sent again. You can do more here when this task changes."
            }
            return false
        }
        guard selectedActivityReceiptJobId == jobId else {
            return true
        }
        guard let job = operationJobsById[jobId],
              InstallJobVersionFingerprint(job: job) == fingerprint
        else {
            errorMessage = "This task changed after you opened it. Refresh it before you \(action)."
            return false
        }
        guard activityAuthorityState(for: job) == .current else {
            errorMessage = presentedActivityCommandDisabledReason
                ?? "SideLink could not check this task on your computer, so you cannot \(action) now. Nothing was changed."
            return false
        }
        return true
    }

    func suspendActivityMutation(
        jobId: String,
        fingerprint: InstallJobVersionFingerprint
    ) -> InstallJobVersionFingerprint {
        activityMutationSuspensions[jobId] = ActivityMutationSuspension(
            fingerprint: fingerprint,
            disposition: .submitting
        )
        return fingerprint
    }

    func suspendActivityMutationIfNeeded(
        for job: InstallJobDetailDTO
    ) -> InstallJobVersionFingerprint {
        suspendActivityMutation(
            jobId: job.id,
            fingerprint: InstallJobVersionFingerprint(job: job)
        )
    }

    func markActivityMutationAccepted(
        jobId: String,
        fingerprint: InstallJobVersionFingerprint?
    ) {
        updateActivityMutationDisposition(
            jobId: jobId,
            fingerprint: fingerprint,
            disposition: .accepted
        )
    }

    func markActivityMutationOutcomeUnknown(
        jobId: String,
        fingerprint: InstallJobVersionFingerprint?
    ) {
        updateActivityMutationDisposition(
            jobId: jobId,
            fingerprint: fingerprint,
            disposition: .outcomeUnknown
        )
    }

    private func updateActivityMutationDisposition(
        jobId: String,
        fingerprint: InstallJobVersionFingerprint?,
        disposition: ActivityMutationDisposition
    ) {
        guard let fingerprint,
              activityMutationSuspensions[jobId]?.fingerprint == fingerprint
        else { return }
        activityMutationSuspensions[jobId] = ActivityMutationSuspension(
            fingerprint: fingerprint,
            disposition: disposition
        )
    }

    func restoreActivityMutationAfterRequestFailure(
        jobId: String,
        fingerprint: InstallJobVersionFingerprint?
    ) {
        guard let fingerprint,
              activityMutationSuspensions[jobId]?.fingerprint == fingerprint
        else { return }
        activityMutationSuspensions.removeValue(forKey: jobId)
    }

    func invalidateActivityMutationAfterStaleRejection(
        jobId: String,
        fingerprint: InstallJobVersionFingerprint?
    ) {
        if let fingerprint,
           activityMutationSuspensions[jobId]?.fingerprint == fingerprint {
            activityMutationSuspensions.removeValue(forKey: jobId)
        }
        activityAuthoritativeVersions.removeValue(forKey: jobId)
        activityAuthorityReadGenerationsByJob[jobId] = ReadClock.tick()
    }

    func expireActivityListAuthority(readGeneration: UInt64) {
        activityAuthoritativeVersions = activityAuthoritativeVersions.filter { jobId, _ in
            if activityReceiptValidationJobId == jobId { return true }
            return (activityAuthorityReadGenerationsByJob[jobId] ?? 0) > readGeneration
        }
    }

    func refreshOperationActivity() async {
        guard let identity = currentPairingIdentity(), isCurrentPairingIdentity(identity) else {
            activityHostReachable = false
            activityAuthoritativeVersions = [:]
            activityError = operationJobsById.isEmpty
                ? "Pair with your computer to see Activity."
                : "Pair again to update this."
            return
        }

        let turn = readings.activity.begin()

        do {
            let jobs = try await api.listInstallJobs(
                baseURL: identity.baseURL,
                token: identity.token,
                policy: .foregroundLiveness
            )
            let syncedAt = authorityNow()
            guard isCurrentPairingIdentity(identity), readings.activity.arrived(syncedAt, turn: turn) else { return }

            mergeOperationJobs(jobs, answerNumber: turn)
            publishActivityListAuthority(jobs, readGeneration: turn)
            activityError = nil
            activityHostReachable = true
            hostReachable = true
            hostLastReachedAt = syncedAt
        } catch HelperAPIError.unauthorized {
            guard isCurrentPairingIdentity(identity) else { return }
            losePairingAuthority(
                pairingIdentity: identity,
                message: "Pair again to update Activity."
            )
        } catch {
            guard isCurrentPairingIdentity(identity), readings.activity.failed("SideLink could not reach your computer.", turn: turn) else { return }
            activityHostReachable = false
            hostReachable = false
            expireActivityListAuthority(readGeneration: turn)
            activityError = operationJobsById.isEmpty
                ? "SideLink could not reach your computer."
                : "SideLink could not reach your computer. This is what it knew last."
        }
    }

    func openDailyOperation(jobId: String) async {
        invalidateDailyOperationSelection()
        let authorityRead = beginActivityReceiptSelection(jobId: jobId)
        selectedOperationJobId = jobId
        installConsolePresentationJobId = jobId
        installConsoleAutoPresentationSuppressed = false
        hasPendingInstallPresentation = false
        forgetInstallCode()
        errorMessage = nil

        if let cached = operationJobsById[jobId] {
            let resolved = applyInstallSnapshot(cached)
            installConsoleTitle = inferredInstallName(for: resolved)
            installConsoleSubtitle = inferredInstallSubtitle(for: resolved)
            installConsolePresented = true
        }

        guard let identity = currentPairingIdentity() else {
            finishActivityReceiptValidationFailure(jobId: jobId, readToken: authorityRead)
            _ = requirePairing(for: "update this task")
            return
        }
        let selection = nextDailyOperationSelectionIdentity(pairingIdentity: identity)

        do {
            async let jobCall = api.getInstallJob(
                baseURL: selection.identity.baseURL,
                token: selection.identity.token,
                jobId: jobId,
                policy: .foregroundLiveness
            )
            async let logCall = refreshActiveInstallLogs(jobId: jobId, pairingIdentity: selection.identity, policy: .foregroundLiveness)
            let job = try await jobCall
            guard isCurrentDailyOperationSelection(
                generation: selection.generation,
                jobId: jobId,
                pairingIdentity: selection.identity
            ) else {
                return
            }

            guard let renderedJob = publishActivityDetailAuthority(
                job,
                readToken: authorityRead
            ) else {
                return
            }
            let resolved = applyInstallSnapshot(renderedJob, pairingIdentity: selection.identity)
            guard resolved.id == jobId else {
                errorMessage = "SideLink could not open this. Refresh Today and try again."
                return
            }

            installConsoleTitle = inferredInstallName(for: resolved)
            installConsoleSubtitle = inferredInstallSubtitle(for: resolved)
            installConsolePresented = true
            if isInstallJobInFlight(resolved) {
                beginPollingInstallJob(jobId: jobId, pairingIdentity: selection.identity)
            }

            guard await logCall else { return }
            guard isCurrentDailyOperationSelection(
                generation: selection.generation,
                jobId: jobId,
                pairingIdentity: selection.identity
            ) else {
                return
            }

            _ = applyInstallSnapshot(renderedJob, hasNewLogs: true, pairingIdentity: selection.identity)
        } catch HelperAPIError.unauthorized {
            losePairingAuthority(
                pairingIdentity: selection.identity,
                message: "Pair again to see this."
            )
        } catch HelperAPIError.notFound(let message) {
            guard isCurrentDailyOperationSelection(
                generation: selection.generation,
                jobId: jobId,
                pairingIdentity: selection.identity
            ) else { return }
            finishActivityReceiptValidationFailure(jobId: jobId, readToken: authorityRead)
            readings[taskLog: jobId].missed(message, since: ReadClock.tick())
            errorMessage = message
        } catch {
            guard isCurrentDailyOperationSelection(
                generation: selection.generation,
                jobId: jobId,
                pairingIdentity: selection.identity
            ) else { return }
            finishActivityReceiptValidationFailure(jobId: jobId, readToken: authorityRead)
            if !Task.isCancelled { readings[taskLog: jobId].missed(error.localizedDescription, since: ReadClock.tick()) }
            errorMessage = "SideLink could not load this from your computer."
        }
    }

    func cancelDailyOperation(
        jobId: String,
        expectedRevision: Int,
        expectedUpdatedAt: String
    ) async {
        guard let identity = await requireCurrentHostAuthority(for: "cancel this") else { return }
        let selection = captureDailyOperationSelection()
        guard let renderedFingerprint = InstallJobVersionFingerprint(
            jobId: jobId,
            revision: expectedRevision,
            updatedAt: expectedUpdatedAt
        ) else {
            errorMessage = "SideLink could not check this task. Refresh it and try again."
            return
        }
        let knownJobs = [operationJobsById[jobId], activeInstallJob?.id == jobId ? activeInstallJob : nil]
            .compactMap { $0 }
        if knownJobs.contains(where: {
            guard let revision = $0.revision else { return false }
            return revision > expectedRevision
                || (revision == expectedRevision && $0.updatedAt != expectedUpdatedAt)
        }) {
            activityAuthoritativeVersions.removeValue(forKey: jobId)
            errorMessage = "This task changed after you opened it. Refresh it before you cancel it."
            return
        }
        guard requireExactActivityMutationAuthorityIfNeeded(
            jobId: jobId,
            fingerprint: renderedFingerprint,
            action: "cancel this"
        ) else { return }
        let suspendedFingerprint = suspendActivityMutation(
            jobId: jobId,
            fingerprint: renderedFingerprint
        )
        var mutationAccepted = false

        errorMessage = nil
        let turn = UUID()
        busy.insert(turn)
        defer { busy.remove(turn) }

        do {
            try await api.cancelInstallJob(
                baseURL: identity.baseURL,
                token: identity.token,
                jobId: jobId,
                expectedRevision: expectedRevision,
                expectedUpdatedAt: expectedUpdatedAt
            )
            guard isCurrentPairingIdentity(identity) else { return }
            mutationAccepted = true
            markActivityMutationAccepted(jobId: jobId, fingerprint: suspendedFingerprint)
            toastMessage = "Asked your computer to cancel this."

            let refreshed: InstallJobDetailDTO?
            do {
                let authorityRead = beginActivityDetailAuthorityRead(jobId: jobId)
                let response = try await api.getInstallJob(
                    baseURL: identity.baseURL,
                    token: identity.token,
                    jobId: jobId,
                    policy: .foregroundLiveness
                )
                refreshed = publishActivityDetailAuthority(response, readToken: authorityRead)
            } catch HelperAPIError.unauthorized {
                throw HelperAPIError.unauthorized
            } catch {
                refreshed = nil
            }
            guard isCurrentPairingIdentity(identity) else { return }
            if let refreshed {
                let renderedJob = operationJobsById[refreshed.id] ?? refreshed
                if selectionStillOwnsFollowUp(
                    selection,
                    operationJobId: jobId,
                    pairingIdentity: identity
                ) {
                    _ = applyInstallSnapshot(renderedJob, pairingIdentity: identity)
                }
            }
            await refreshDailyOperations(pairingIdentity: identity)
        } catch HelperAPIError.commandRejected(let statusCode, let code, let message) {
            guard isCurrentPairingIdentity(identity) else { return }
            if !mutationAccepted {
                if statusCode == 408 {
                    markActivityMutationOutcomeUnknown(
                        jobId: jobId,
                        fingerprint: suspendedFingerprint
                    )
                } else if statusCode == 404 || code == "JOB_VERSION_MISMATCH" || code == "JOB_NOT_FOUND" {
                    invalidateActivityMutationAfterStaleRejection(
                        jobId: jobId,
                        fingerprint: suspendedFingerprint
                    )
                } else {
                    restoreActivityMutationAfterRequestFailure(
                        jobId: jobId,
                        fingerprint: suspendedFingerprint
                    )
                }
            }
            errorMessage = statusCode == 408
                ? "Your computer may have cancelled this, but did not say so. SideLink does not ask again until this task changes."
                : message
        } catch HelperAPIError.unauthorized {
            guard isCurrentPairingIdentity(identity) else { return }
            if !mutationAccepted {
                restoreActivityMutationAfterRequestFailure(
                    jobId: jobId,
                    fingerprint: suspendedFingerprint
                )
            }
            losePairingAuthority(
                pairingIdentity: identity,
                message: "Pair again to cancel this."
            )
        } catch {
            guard isCurrentPairingIdentity(identity) else { return }
            if !mutationAccepted {
                markActivityMutationOutcomeUnknown(
                    jobId: jobId,
                    fingerprint: suspendedFingerprint
                )
            }
            errorMessage = mutationAccepted
                ? "Your computer got the request to cancel this. SideLink could not check yet how it went."
                : "Your computer may have cancelled this, but did not say so. SideLink does not ask again until this task changes."
        }
    }

    func cancelPresentedInstallJob(renderedJob: InstallJobDetailDTO) async {
        guard renderedJob.eligibleCommands.contains("cancel") else {
            return
        }
        guard let revision = renderedJob.revision else {
            errorMessage = "SideLink could not check this task. Refresh it and try again."
            return
        }
        await cancelDailyOperation(
            jobId: renderedJob.id,
            expectedRevision: revision,
            expectedUpdatedAt: renderedJob.updatedAt
        )
    }
}
