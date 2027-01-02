import CryptoKit
import Foundation

/// Something that was sent with a key, kept until it is known whether the computer took it. It outlives the app.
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
    var sentAt = Date()

    var id: String { key }

    static func fingerprint(of link: String) -> String {
        SHA256.hash(data: Data(link.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

/// What became of one, as far as the computer can say.
struct OrderNews: Identifiable {
    let order: UnansweredOrder
    /// Nil when it never arrived.
    let job: InstallJobDetailDTO?

    var id: String { order.key }
}

@MainActor
enum UnansweredOrders {
    static let storageKey = "unansweredOrders"

    static func of(pairingId: String?) -> [UnansweredOrder] {
        all.filter { $0.pairingId == pairingId }
    }

    /// Sends it, and sends it with the key from before when it is still not known whether that one arrived.
    /// Only an answer or a refusal ends it. Without either it stays.
    static func send<Receipt>(_ order: UnansweredOrder, _ ask: (_ key: String) async throws -> Receipt) async throws -> Receipt {
        var order = of(pairingId: order.pairingId).first { $0.work == order.work } ?? order
        order.sentAt = Date()
        all = all.filter { $0.key != order.key } + [order]
        do {
            let receipt = try await ask(order.key)
            retire(order.key)
            return receipt
        } catch {
            if error.isRefusal { retire(order.key) }
            throw error
        }
    }

    static func retire(_ key: String) { all.removeAll { $0.key == key } }

    /// Nobody can ask about the ones of a pairing that is over.
    static func keepOnly(pairingId: String) { all.removeAll { $0.pairingId != pairingId } }

    private static var all: [UnansweredOrder] {
        get {
            UserDefaults.standard.data(forKey: storageKey).flatMap { try? JSONDecoder().decode([UnansweredOrder].self, from: $0) } ?? []
        }
        set {
            UserDefaults.standard.set(try? JSONEncoder().encode(newValue), forKey: storageKey)
        }
    }
}
