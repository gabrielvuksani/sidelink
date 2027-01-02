import CryptoKit
import Foundation

/// Something that was sent with a key, kept until it is known what became of it. It outlives the app.
/// It holds no token, password or code. Of a link only a fingerprint is kept, because a link can hold a key of its own.
struct UnansweredOrder: Codable, Equatable, Identifiable {
    enum Work: Codable, Equatable {
        case install(fileId: String, link: String?, accountId: String, deviceUdid: String)
        case renewal(appId: String)
        case reactivation(appId: String)

        var operation: InstallOperationKind {
            switch self {
            case .install: return .install
            case .renewal: return .refresh
            case .reactivation: return .reactivation
            }
        }
    }

    /// The computer does the same key only once.
    let key: String
    let pairingId: String
    let work: Work
    let appName: String
    let deviceName: String
    /// One time it was sent.
    struct Sending: Codable, Equatable {
        let id: UUID
        let at: Date
    }

    /// Each time it was sent and may have arrived, as far as the phone knows.
    var open: [Sending] = []
    /// Asked long after that, the computer had no record of it.
    var hasNoRecord = false

    var id: String { key }

    static func fingerprint(of link: String) -> String {
        SHA256.hash(data: Data(link.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

// MARK: - What each answer proves

/// The one place that decides what the phone may conclude, and when a key is given up. Somebody can press again, the
/// phone sends again by itself when an answer is lost, and the app can be closed in between, so one key can have been
/// sent several times. An answer is about one of them.
///
/// | What the phone hears | What it proves |
/// | --- | --- |
/// | A task, to what was sent or to a question about the key | The computer has it. The key is done. |
/// | A refusal | This one time started nothing. An earlier time without an answer still may have. |
/// | It never left the phone | The same. |
/// | Nothing, an error of the computer, or the answer of something that is not SideLink | Nothing. |
/// | The computer has no record of the key | That it has none now. What was sent a moment ago may still arrive, and something can have been started: a task goes with its Apple Account. So the key stays, and somebody has to look. |
/// | The computer does not know the question | Nothing. |
extension UnansweredOrder {
    enum Answer: Equatable { case task, refusal, neverLeft, nothing }
    /// Only these give up a key. Until then the same wish goes out with the same key, and cannot start twice.
    enum End: Equatable { case taken, startedNothing }

    /// Longer than anything can be on its way to the computer.
    static let longestWay: TimeInterval = 5 * 60

    mutating func leaves(_ sending: UUID, at now: Date) {
        open.append(Sending(id: sending, at: now))
        hasNoRecord = false
    }

    /// The answer to one time it was sent. Without an end the key stays.
    mutating func hears(_ answer: Answer, to sending: UUID) -> End? {
        switch answer {
        case .task:
            return .taken
        case .refusal, .neverLeft:
            open.removeAll { $0.id == sending }
            return open.isEmpty ? .startedNothing : nil
        case .nothing:
            return nil
        }
    }

    /// The computer said that it has no record. What counts is when it was asked and not when its answer came, against
    /// the last time that may still be on its way. One that was refused is not.
    mutating func hearsOfNoRecord(askedAt: Date, isUnderWay: Bool) {
        let last = open.map(\.at).max() ?? .distantPast
        if !isUnderWay, askedAt.timeIntervalSince(last) > Self.longestWay { hasNoRecord = true }
    }
}

extension Error {
    /// What this proves about the one request it came from.
    var asAnswer: UnansweredOrder.Answer {
        switch self as? HelperAPIError {
        case .notSent, .invalidURL: return .neverLeft
        // The computer has this key already, from something that was not quite the same. Its task can be looked up.
        case .commandRejected(_, "COMMAND_CONFLICT", _): return .nothing
        case .commandRejected(let statusCode, _, _): return (400 ..< 500).contains(statusCode) && statusCode != 408 ? .refusal : .nothing
        case .unauthorized, .notFound: return .refusal
        case .appleRefused, .server, .decoding, .notSideLink, nil: return .nothing
        }
    }

    /// This one request has started and changed nothing.
    var isRefusal: Bool { asAnswer == .refusal || asAnswer == .neverLeft }

    /// SideLink on the computer said something, even when it said no.
    var isAnswer: Bool {
        switch self as? HelperAPIError {
        case .notSideLink, .notSent, .invalidURL: return false
        case .some: return true
        case nil: return self is DecodingError
        }
    }

    /// Why something is not here. What iOS says about a connection or a field helps nobody.
    var whyNotHere: String {
        if self is DecodingError { return HelperAPIError.decoding.localizedDescription }
        return self is HelperAPIError ? localizedDescription : "SideLink could not reach your computer."
    }

    /// It can be over in a moment, so what is safe twice may be sent again.
    var mayPassByItself: Bool {
        switch self as? HelperAPIError {
        case .commandRejected(let statusCode, _, _), .notSideLink(let statusCode): return (500 ..< 600).contains(statusCode)
        default: break
        }
        if self is HelperAPIError || self is CancellationError { return false }
        guard let error = self as? URLError else { return true }
        switch error.code {
        case .timedOut, .networkConnectionLost, .notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed,
             .resourceUnavailable, .internationalRoamingOff, .callIsActive, .dataNotAllowed:
            return true
        default:
            return false
        }
    }
}

// MARK: - What stands there for it

/// What is known about one, in the words the phone says it with.
enum OrderStanding {
    case waiting
    /// SideLink on the computer is too old to be asked.
    case cannotBeAsked
    case noRecord
    case task(InstallJobDetailDTO)

    var isFailure: Bool {
        guard case .task(let job) = self else { return false }
        return job.status == "failed"
    }

    func words(for order: UnansweredOrder) -> String {
        switch self {
        case .waiting:
            return "Your computer has not said whether it got this. SideLink asks when it answers again."
        case .cannotBeAsked:
            return "SideLink on your computer is too old to say whether it got this. \(Self.look(order))"
        case .noRecord:
            return "Your computer has no record of this. \(Self.look(order))"
        case .task(let job):
            let isOver = ["completed", "failed"].contains(job.status)
            let result = isOver ? taskResultText(job.operationKind, status: job.status, outcome: job.outcome, reason: job.outcomeReason) : job.statusText
            return "Your computer got this. \(result)."
        }
    }

    private static func look(_ order: UnansweredOrder) -> String {
        "Look at \(order.deviceName.isEmpty ? "your device" : order.deviceName) and in Installed before you start it again."
    }

    /// Right after it was sent. With a refusal only an earlier time is in doubt.
    static func inDoubt(_ error: Error) -> String {
        let doubt = "SideLink finds out when it answers. Trying again does not start it twice."
        guard error.asAnswer == .refusal else { return "Your computer did not say whether it got this. \(doubt)" }
        let reason = error.localizedDescription
        return "\(reason)\(reason.hasSuffix(".") ? "" : ".") But your computer did not say whether it got this the first time. \(doubt)"
    }
}

/// The task that was found for one. It stands there until the person closes it.
struct OrderNews: Identifiable {
    let order: UnansweredOrder
    let job: InstallJobDetailDTO

    var id: String { order.key }
}

// MARK: - Sending and keeping them

@MainActor
enum UnansweredOrders {
    static let storageKey = "unansweredOrders"
    private static let mostTimes = 3
    /// What this app waits for right now. Whatever was on its way when the app was closed has no answer any more.
    private static var underWay: Set<UUID> = []

    static func of(pairingId: String?) -> [UnansweredOrder] {
        all.filter { $0.pairingId == pairingId }
    }

    /// Sends it, with the key from before when it is still not known what became of that one. Each time it goes out is
    /// written down first. When no good answer comes it goes out again by itself, which is safe only with a key.
    static func send<Receipt>(
        _ wanted: UnansweredOrder,
        now: () -> Date = Date.init,
        _ ask: (_ key: String) async throws -> Receipt
    ) async throws -> Receipt {
        var order = of(pairingId: wanted.pairingId).first { $0.work == wanted.work } ?? wanted
        var time = 1
        while true {
            let sending = UUID()
            order.leaves(sending, at: now())
            keep(order)
            underWay.insert(sending)
            defer { underWay.remove(sending) }
            do {
                let receipt = try await ask(order.key)
                hear(.task, to: sending, of: order.key)
                return receipt
            } catch {
                hear(error.asAnswer, to: sending, of: order.key)
                guard time < mostTimes, error.mayPassByItself, !Task.isCancelled else { throw error }
                try? await Task.sleep(nanoseconds: UInt64(time) * 1_000_000_000)
                if Task.isCancelled { throw error }
                // Found out in another way meanwhile, or its pairing is over.
                guard let kept = all.first(where: { $0.key == order.key }) else { throw HelperAPIError.notSent }
                order = kept
                time += 1
            }
        }
    }

    /// Nobody knows what became of it.
    static func isInDoubt(_ order: UnansweredOrder) -> Bool {
        of(pairingId: order.pairingId).contains { $0.work == order.work }
    }

    /// The computer said that it has no record of this key. It may have been sent again since it was asked.
    static func hearOfNoRecord(of key: String, askedAt: Date) {
        guard var order = all.first(where: { $0.key == key }) else { return }
        order.hearsOfNoRecord(askedAt: askedAt, isUnderWay: !underWay.isDisjoint(with: order.open.map(\.id)))
        keep(order)
    }

    /// The computer has it, or the person goes by something else.
    static func retire(_ key: String) { all.removeAll { $0.key == key } }

    /// Nobody can ask about the ones of a pairing that is over.
    static func keepOnly(pairingId: String) { all.removeAll { $0.pairingId != pairingId } }

    private static func hear(_ answer: UnansweredOrder.Answer, to sending: UUID, of key: String) {
        guard var order = all.first(where: { $0.key == key }) else { return }
        if order.hears(answer, to: sending) == nil { keep(order) } else { retire(key) }
    }

    private static func keep(_ order: UnansweredOrder) {
        all = all.filter { $0.key != order.key } + [order]
    }

    private static var all: [UnansweredOrder] {
        get {
            UserDefaults.standard.data(forKey: storageKey).flatMap { try? JSONDecoder().decode([UnansweredOrder].self, from: $0) } ?? []
        }
        set {
            UserDefaults.standard.set(try? JSONEncoder().encode(newValue), forKey: storageKey)
        }
    }
}
