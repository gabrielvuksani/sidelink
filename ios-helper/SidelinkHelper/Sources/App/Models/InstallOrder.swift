import Foundation

/// What a press on Install takes with it. It is sent like this or not at all.
struct InstallTarget {
    let pairing: HelperViewModel.PairingIdentity
    let accountId: String
    let appleId: String
    let deviceUdid: String
    let deviceName: String

    func words(after start: String) -> String {
        "\(start). Signed with \(appleId), for \(deviceName)."
    }
}

/// One press on Install, for as long as its page is open.
struct InstallOrder {
    enum AppFile: Equatable {
        case inLibrary(id: String)
        /// From a source. The computer has to get it first.
        case link(String)
    }

    let file: AppFile
    let appName: String
    let origin: String
    let target: InstallTarget
    /// The file in Library. For a link it is known once the computer has it.
    var fileId: String?
    /// The computer does the same key only once.
    var key = UUID().uuidString
    /// The task the computer made of it.
    var jobId: String?

    func isSame(as other: InstallOrder) -> Bool {
        file == other.file && target.accountId == other.target.accountId
            && target.deviceUdid == other.target.deviceUdid && target.pairing == other.target.pairing
    }

    /// The same press from before, also from before the app was closed.
    func isSame(as waiting: UnansweredOrder) -> Bool {
        guard case .install(let fileId, let link, let accountId, let deviceUdid) = waiting.work,
              waiting.pairingId == target.pairing.id, accountId == target.accountId, deviceUdid == target.deviceUdid
        else { return false }
        switch file {
        case .inLibrary(let id): return link == nil && fileId == id
        case .link(let address): return link == UnansweredOrder.fingerprint(of: address)
        }
    }

    func unanswered(fileId: String) -> UnansweredOrder {
        var link: String?
        if case .link(let address) = file { link = UnansweredOrder.fingerprint(of: address) }
        return UnansweredOrder(
            key: key,
            pairingId: target.pairing.id,
            work: .install(fileId: fileId, link: link, accountId: target.accountId, deviceUdid: target.deviceUdid),
            appName: appName,
            deviceName: target.deviceName
        )
    }
}

/// What Retry Install does.
enum InstallRetry: Equatable {
    /// The same request with the same key, because nobody knows whether it arrived.
    case sameOrder
    /// A new request, because the last one failed or surely did not start.
    case newOrder
}
