import Foundation

// MARK: - What was started, and by whom

extension HelperViewModel {
    /// Each press has its own turn, so one that ends does not end the others.
    func whileBusy(_ work: () async -> Void) async {
        let turn = UUID()
        busy.insert(turn)
        defer { busy.remove(turn) }
        await work()
    }

    /// The page that shows a task belongs to whoever took it last. A late result of an earlier press only shows in Activity.
    func takeConsole() -> UInt64 {
        dailyOperationSelectionGeneration &+= 1
        return dailyOperationSelectionGeneration
    }

    func stillHasConsole(_ turn: UInt64) -> Bool {
        dailyOperationSelectionGeneration == turn
    }

    /// Sends something the computer does once for each key.
    func sendOnce<Receipt>(_ order: UnansweredOrder, _ ask: (_ key: String) async throws -> Receipt) async throws -> Receipt {
        defer { readUnansweredOrders() }
        return try await UnansweredOrders.send(order, now: authorityNow) { key in
            readUnansweredOrders()
            return try await ask(key)
        }
    }

    func readUnansweredOrders() {
        unansweredOrders = UnansweredOrders.of(pairingId: currentPairingIdentity()?.id)
    }

    /// For something that is done to an app on a device.
    func order(_ work: UnansweredOrder.Work, appId: String, pairingIdentity identity: PairingIdentity) -> UnansweredOrder {
        let app = installedApps.first { $0.id == appId }
        return UnansweredOrder(
            key: UUID().uuidString,
            pairingId: identity.id,
            work: work,
            appName: app.map { $0.appName ?? $0.originalBundleId } ?? "An app",
            deviceName: app.map { deviceName($0.deviceUdid) } ?? "your device"
        )
    }

    /// After the computer took it. Activity shows it by itself.
    func follow(_ jobId: String?, console: UInt64, pairingIdentity identity: PairingIdentity) async {
        if stillHasConsole(console) { expectedInstallJobId = jobId }
        await refreshAll(pairingIdentity: identity)
        guard isCurrentPairingIdentity(identity), stillHasConsole(console) else { return }
        if let jobId {
            await observeAcceptedInstallJob(jobId: jobId, pairingIdentity: identity)
        } else {
            await refreshLatestInstallJob(pairingIdentity: identity)
        }
    }

    /// Says why something did not start, or that nobody knows whether it did.
    func notStarted(_ error: Error, order: UnansweredOrder, console: UInt64, pairingIdentity identity: PairingIdentity) async {
        guard isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
        let isInDoubt = UnansweredOrders.isInDoubt(order)
        // Whoever pressed has left, or it is found out already.
        if !isInDoubt, case HelperAPIError.notSent = error { return }
        let words = isInDoubt ? OrderStanding.inDoubt(error) : error.localizedDescription
        if stillHasConsole(console) {
            errorMessage = words
        } else {
            toastMessage = "\(order.appName): \(words)"
        }
        if isInDoubt { await lookForUnansweredOrders(pairingIdentity: identity) }
    }

    // MARK: - Finding out

    /// Asks the computer what became of them. It only looks, so nothing starts again.
    func lookForUnansweredOrders(pairingIdentity identity: PairingIdentity) async {
        readUnansweredOrders()
        for order in unansweredOrders {
            let askedAt = authorityNow()
            let turn = ReadClock.tick()
            do {
                let job = try await api.findInstallJob(baseURL: identity.baseURL, token: identity.token, key: order.key)
                guard isCurrentPairingIdentity(identity) else { return }
                if let job {
                    await found(job, for: order, pairingIdentity: identity)
                } else {
                    UnansweredOrders.hearOfNoRecord(of: order.key, askedAt: askedAt)
                    readUnansweredOrders()
                    if let order = unansweredOrders.first(where: { $0.key == order.key }), order.hasNoRecord, isOnItsPage(order) {
                        errorMessage = OrderStanding.noRecord.words(for: order)
                    }
                }
            } catch {
                // An older SideLink has no such address, and that is an answer too.
                guard isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity), !Task.isCancelled else { return }
                tellOfComputer(error, turn: turn)
                return
            }
        }
    }

    func lookForUnansweredOrders() async {
        guard let identity = currentPairingIdentity() else { return }
        await lookForUnansweredOrders(pairingIdentity: identity)
    }

    private func found(_ job: InstallJobDetailDTO, for order: UnansweredOrder, pairingIdentity identity: PairingIdentity) async {
        // Answered in another way meanwhile.
        guard UnansweredOrders.of(pairingId: identity.id).contains(where: { $0.key == order.key }) else { return }
        let isOnItsPage = isOnItsPage(order)
        if lastInstallOrder?.key == order.key { lastInstallOrder?.jobId = job.id }
        guard isOnItsPage else { return settle(OrderNews(order: order, job: job)) }
        UnansweredOrders.retire(order.key)
        readUnansweredOrders()
        errorMessage = nil
        await observeAcceptedInstallJob(jobId: job.id, pairingIdentity: identity)
    }

    private func isOnItsPage(_ order: UnansweredOrder) -> Bool {
        lastInstallOrder?.key == order.key && hasPendingInstallPresentation && installConsolePresented
    }

    func standing(of order: UnansweredOrder) -> OrderStanding {
        if order.hasNoRecord { return .noRecord }
        return computer == .tooOld ? .cannotBeAsked : .waiting
    }

    /// The task goes on after it was found, so this is the newest the phone knows about it.
    func standing(of news: OrderNews) -> OrderStanding {
        guard let known = operationJobsById[news.job.id], InstallJobSnapshotOrdering.shouldAccept(current: news.job, incoming: known)
        else { return .task(news.job) }
        return .task(known)
    }

    private func settle(_ news: OrderNews) {
        UnansweredOrders.retire(news.id)
        readUnansweredOrders()
        orderNews = orderNews.filter { $0.id != news.id } + [news]
    }

    /// The person has read it, or goes by Activity where the computer cannot say.
    func close(_ order: UnansweredOrder) {
        UnansweredOrders.retire(order.key)
        readUnansweredOrders()
        orderNews.removeAll { $0.id == order.key }
    }
}
