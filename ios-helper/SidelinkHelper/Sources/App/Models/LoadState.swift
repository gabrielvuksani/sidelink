import Foundation

/// What the phone reads from the computer and shows as a list, a number or a log.
enum LoadedThing: Hashable {
    case accounts, devices, files, apps, otherApps, renewals, sources, trustedSources, activity, logs, appIds, certificates
    /// Each task has a log of its own.
    case taskLog(jobId: String)

    /// Without a pairing the phone reads the sources itself.
    var needsPairing: Bool { self != .sources && self != .trustedSources }
}

/// Whether the phone knows it. An empty list and a zero prove nothing before a read has worked.
enum LoadState: Equatable {
    case loading
    case failed(String)
    /// An earlier read worked, the last one did not.
    case stale(String)
    case loaded

    var problem: String? {
        switch self {
        case .loading, .loaded: return nil
        case .failed(let problem), .stale(let problem): return problem
        }
    }

    /// False while there are at most some of the rows, such as the lines this device wrote itself.
    var isKnown: Bool {
        switch self {
        case .loaded, .stale: return true
        case .loading, .failed: return false
        }
    }

    /// An old zero says nothing about now.
    func knows(_ count: Int) -> Bool { self == .loaded || (isKnown && count > 0) }

    /// The number when it is known, else a dash.
    func number(_ count: Int) -> String { knows(count) ? "\(count)" : Self.unknownNumber }

    static let unknownNumber = "–"
}
