import Foundation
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

    /// As after a question to the computer that ended like this.
    func lastQuestionEnded(_ state: ComputerState) {
        let turn = ReadClock.tick()
        switch state {
        case .notReached: computerDidNotAnswer(turn)
        case .answers: computerAnswered(turn, isTooOld: false)
        case .tooOld: computerAnswered(turn, isTooOld: true)
        }
    }

    /// Today has just come.
    func todayArrived(at date: Date) {
        let turn = ReadClock.tick()
        computerAnswered(turn, isTooOld: false)
        dailyOperationsAnswered = turn
        dailyOperationsLastSyncedAt = date
        publishCurrentDailyOperationsAuthority(syncedAt: date)
    }

    /// The list of tasks has just come.
    func tasksArrived(_ jobs: [InstallJobDetailDTO]) {
        let turn = ReadClock.tick()
        computerAnswered(turn)
        mergeOperationJobs(jobs, answerNumber: turn)
        publishActivityListAuthority(jobs, readGeneration: turn)
    }

    /// The computer has just said how its settings are.
    func markConfigLoaded() { readings.config.end(nil) }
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
