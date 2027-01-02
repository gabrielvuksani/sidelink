@testable import SidelinkHelper

/// For screens that are drawn without a computer.
@MainActor
extension HelperViewModel {
    func markLoaded(_ things: LoadedThing...) {
        for thing in things { readings.end(thing, problem: nil) }
    }

    func markNotLoaded(_ things: LoadedThing..., because problem: String) {
        for thing in things { readings.end(thing, problem: problem) }
    }
}

@MainActor
private extension Readings {
    mutating func end(_ thing: LoadedThing, problem: String?) {
        switch thing {
        case .accounts: accounts.end(problem)
        case .devices: devices.end(problem)
        case .files: files.end(problem)
        case .apps: apps.end(problem)
        case .otherApps: otherApps.end(problem)
        case .renewals: renewals.end(problem)
        case .sources: sources.end(problem)
        case .trustedSources: trustedSources.end(problem)
        case .activity: activity.end(problem)
        case .logs: logs.end(problem)
        case .appIds: appIds.end(problem)
        case .certificates: certificates.end(problem)
        case .taskLog(let jobId): self[taskLog: jobId].end(problem)
        }
    }
}

@MainActor
private extension Load {
    mutating func end(_ problem: String?) {
        let turn = begin()
        if let problem { failed(problem, turn: turn) } else { arrived(value, turn: turn) }
    }
}
