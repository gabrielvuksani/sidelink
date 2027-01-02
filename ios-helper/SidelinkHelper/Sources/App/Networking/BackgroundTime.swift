import UIKit

/// iOS stops an app soon after somebody leaves it, and then its connections break off. So what waits for an answer asks
/// for the time it may still have, about half a minute, and looks again when somebody is back.
@MainActor
enum BackgroundTime {
    static var isInFront: () -> Bool = { UIApplication.shared.applicationState != .background }

    /// Runs out like a connection that broke off: the answer cannot come any more, and nobody waits for it in vain.
    static func keep<Value: Sendable>(
        begin: (@escaping @MainActor @Sendable () -> Void) -> UIBackgroundTaskIdentifier = { UIApplication.shared.beginBackgroundTask(withName: "Waiting for Apple", expirationHandler: $0) },
        end: @escaping @MainActor @Sendable (UIBackgroundTaskIdentifier) -> Void = { UIApplication.shared.endBackgroundTask($0) },
        _ work: @escaping @Sendable () async throws -> Value
    ) async throws -> Value {
        let running = Task { try await work() }
        let time = Lease(end: end)
        time.id = begin {
            time.isOver = true
            running.cancel()
            // iOS ends the app when nobody says so right here.
            time.giveBack()
        }
        defer { time.giveBack() }
        do {
            return try await withTaskCancellationHandler { try await running.value } onCancel: { running.cancel() }
        } catch {
            throw time.isOver ? URLError(.networkConnectionLost) : error
        }
    }

    static func waitUntilInFront() async {
        guard !isInFront() else { return }
        for await _ in NotificationCenter.default.notifications(named: UIApplication.willEnterForegroundNotification).map({ _ in }) { return }
    }

    @MainActor
    private final class Lease {
        var id = UIBackgroundTaskIdentifier.invalid
        var isOver = false
        private let end: @MainActor @Sendable (UIBackgroundTaskIdentifier) -> Void

        init(end: @escaping @MainActor @Sendable (UIBackgroundTaskIdentifier) -> Void) { self.end = end }

        func giveBack() {
            guard id != .invalid else { return }
            end(id)
            id = .invalid
        }
    }
}
