import Foundation

// MARK: - What was started, and by whom

extension HelperViewModel {
    /// Longer than anything can be on its way to the computer.
    static let longestWay: TimeInterval = 5 * 60

    static let mayHaveArrived =
        "Your computer did not say whether it got this. SideLink finds out when it answers. Trying again does not start it twice."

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
        return try await UnansweredOrders.send(order) { key in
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
    func notStarted(_ error: Error, appName: String, mayHaveArrived: Bool, console: UInt64, pairingIdentity identity: PairingIdentity) async {
        guard isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
        let words = mayHaveArrived ? Self.mayHaveArrived : error.localizedDescription
        if stillHasConsole(console) {
            errorMessage = words
        } else {
            toastMessage = "\(appName): \(words)"
        }
        if mayHaveArrived { await lookForUnansweredOrders(pairingIdentity: identity) }
    }

    // MARK: - Finding out

    /// Asks the computer what became of them. It only looks, so nothing starts again.
    func lookForUnansweredOrders(pairingIdentity identity: PairingIdentity) async {
        readUnansweredOrders()
        for order in unansweredOrders {
            do {
                let job = try await api.findInstallJob(baseURL: identity.baseURL, token: identity.token, key: order.key)
                guard isCurrentPairingIdentity(identity) else { return }
                ordersCannotBeFound = false
                if let job {
                    await found(job, for: order, pairingIdentity: identity)
                } else if authorityNow().timeIntervalSince(order.sentAt) > Self.longestWay {
                    settle(OrderNews(order: order, job: nil))
                }
            } catch HelperAPIError.notFound {
                // An older SideLink has no such address.
                guard isCurrentPairingIdentity(identity) else { return }
                ordersCannotBeFound = true
                return
            } catch {
                _ = handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity)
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
        let isOnItsPage = lastInstallOrder?.key == order.key && hasPendingInstallPresentation && installConsolePresented
        if lastInstallOrder?.key == order.key { lastInstallOrder?.jobId = job.id }
        guard isOnItsPage else { return settle(OrderNews(order: order, job: job)) }
        UnansweredOrders.retire(order.key)
        readUnansweredOrders()
        errorMessage = nil
        await observeAcceptedInstallJob(jobId: job.id, pairingIdentity: identity)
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
