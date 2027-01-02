import Foundation

/// When something on a page was looked at last.
enum LastChecked: Equatable {
    case at(Date)
    case never
    case notKnown
    /// The sentence above says enough.
    case unsaid

    init(_ date: Date?) { self = date.map(Self.at) ?? .notKnown }
}

/// What a page says about the computer. The time belongs to it, so "not checked" never stands beside one.
struct ComputerNotice: Equatable {
    let title: String
    let detail: String
    let tone: TodayLedgerTone
    let systemImage: String
    var badge: String?
    var checked = LastChecked.never
}

// MARK: - What is up to date

extension HelperViewModel {
    /// The one answer to "is this up to date?". This device is paired, the computer answers and is not too old, and this
    /// very thing was asked for after the last time it did not answer. That something else has an answer since then
    /// says nothing about it.
    func isUpToDate(askedAt turn: UInt64) -> Bool { hasPairingCredential && contact.hasAnsweredSince(turn) }

    var hasCurrentActivitySnapshot: Bool {
        (readings.activity.current ?? nil) != nil && isUpToDate(askedAt: readings.activity.answered)
    }

    /// Today is also only as good as its time.
    func hasCurrentDailyOperationsAuthority() -> Bool {
        guard isUpToDate(askedAt: dailyOperationsAnswered),
              dailyOperations != nil,
              dailyOperationsError == nil,
              !dailyOperationsAuthorityExpired,
              let syncedAt = dailyOperationsLastSyncedAt
        else { return false }
        return authorityNow().timeIntervalSince(syncedAt) < authorityTTL
    }
}

// MARK: - What the pages say in each state of the computer

extension HelperViewModel {
    /// What every sentence goes by. Without a pairing nothing is said about the computer or the network, and before its
    /// first question has ended nobody knows whether it can be reached.
    enum Standing { case notPaired, asking, away, answers, tooOld }

    var standing: Standing {
        if !hasPairingCredential { return .notPaired }
        switch computer {
        case .notReached: return contact.hasHeardNothingYet ? .asking : .away
        case .answers: return .answers
        case .tooOld: return .tooOld
        }
    }

    private static let waitingForComputer = "Waiting for your computer to answer. If this stays, check that it is on and on the same network."
    private static let askingComputer = "SideLink is asking your computer. This takes a moment."

    /// The first question to a computer that is off has no end for more than a minute, so this says what can be wrong.
    private var askingNotice: ComputerNotice {
        ComputerNotice(
            title: "Asking your computer",
            detail: standing == .asking ? "If this stays, check that it is on and on the same network." : "This takes a moment.",
            tone: .neutral,
            systemImage: "arrow.triangle.2.circlepath",
            badge: "Checking"
        )
    }

    private var tooOldNotice: ComputerNotice {
        ComputerNotice(
            title: "SideLink there is too old",
            detail: "Your computer answers, and SideLink there has to be updated.",
            tone: .warning,
            systemImage: "arrow.down.circle",
            badge: "Update needed",
            checked: LastChecked(hostLastReachedAt)
        )
    }

    private func fromBeforeNotice(_ detail: String, checked: LastChecked) -> ComputerNotice {
        ComputerNotice(
            title: "This may be out of date",
            detail: detail,
            tone: .warning,
            systemImage: "clock.badge.exclamationmark",
            badge: "Out of date",
            checked: checked
        )
    }

    // MARK: Settings

    var hostConnectionLabel: String {
        switch standing {
        case .notPaired: return "Not paired"
        case .asking: return "Checking"
        case .away: return "Out of reach"
        case .answers: return "In reach"
        case .tooOld: return "Update needed"
        }
    }

    // MARK: Today

    /// Then the top of Today says everything, and nothing below repeats it.
    var todayOnlyNeedsAnUpdate: Bool { standing == .tooOld && dailyOperations == nil }

    var todayNotice: ComputerNotice {
        let from = LastChecked(dailyOperations.flatMap { todayLedgerDate(from: $0.generatedAt) })
        if !dailyOperationsAreStale {
            return ComputerNotice(title: "Your computer answered", detail: "It can renew apps when you ask.", tone: .success, systemImage: "checkmark.circle.fill", checked: from)
        }
        if standing == .tooOld { return tooOldNotice }
        if dailyOperations != nil {
            return fromBeforeNotice(todayCommandsUnavailableReason ?? "You can still look around, but renewing waits until your computer answers again.", checked: from)
        }
        switch standing {
        case .notPaired:
            return ComputerNotice(title: "Not paired", detail: "Pair in Settings so SideLink can check your apps.", tone: .neutral, systemImage: "link.badge.plus", badge: "Not checked")
        case .answers where dailyOperationsError != nil:
            return ComputerNotice(title: "Your computer answers", detail: "Today did not load. Pull down to try again.", tone: .neutral, systemImage: "exclamationmark.circle", checked: .unsaid)
        case .asking, .answers, .tooOld:
            return askingNotice
        case .away:
            return ComputerNotice(
                title: "Can't reach your computer",
                detail: "Pull down to refresh when your computer is on and on the same network.",
                tone: .neutral,
                systemImage: "wifi.exclamationmark",
                badge: "Not checked"
            )
        }
    }

    /// What stands in Today while there is nothing to show.
    var todayMissing: (title: String, detail: String) {
        switch standing {
        case .notPaired:
            return mustPairAgainAfterUpdate
                ? ("Pair again after the update", "This version needs a new pairing. Your apps and Apple Accounts are still on your computer. Open Settings and enter the code SideLink shows there. Before you install an app, check the Apple Account and the device it says above Install.")
                : ("Pair with your computer to begin", "Open Settings and enter the code SideLink shows on your computer.")
        case .answers, .asking, .tooOld:
            guard let why = dailyOperationsError else { return (askingNotice.title, askingNotice.detail) }
            return ("Today did not load", "\(why) Pull down to try again.")
        case .away:
            let why = dailyOperationsError.map { "\($0) " } ?? ""
            return ("Waiting for your computer", "\(why)Pull down to refresh when your computer is on and on the same network.")
        }
    }

    var todayInteractionPolicy: TodayInteractionPolicy {
        TodayInteractionPolicy(hasPairingCredential: hasPairingCredential, hasCurrentCommandAuthority: !dailyOperationsAreStale, isLoading: isLoading)
    }

    /// Under the headline. It only promises a press that works at that moment.
    var todaySummary: String {
        guard let today = dailyOperations else {
            if todayOnlyNeedsAnUpdate {
                return "It is too old for this app, so you cannot install or renew from here. Update it there, then pull down to refresh. Your apps and Apple Accounts stay."
            }
            return hasPairingCredential ? "Here you see when they expire." : "Pair with SideLink on your computer to see when your apps expire."
        }
        if !today.actions.isEmpty { return "Below it says what to do, or what happens next." }
        if today.expiryPressure.contains(where: { $0.expired && !$0.recoveryInFlight }) { return "Expired apps won't open until they are renewed." }
        if !today.operations.isEmpty {
            guard todayInteractionPolicy.canInspectOperation else { return "Pair again to follow it." }
            return dailyOperationsAreStale ? "You can still open it below." : "You can follow it below. Nothing needs you."
        }
        if today.dueNextSteps?.isEmpty == false { return "Below it says what happens next." }
        if !today.expiryPressure.isEmpty {
            return dailyOperationsAreStale
                ? "They have to be renewed before they expire."
                : "Your computer can renew them while this device is on the same network. Tap Renew Now to start."
        }
        return today.fleet.apps.active == 0 ? "Apps you install with SideLink show up here." : "None expires in the next \(today.renewalWindowText)."
    }

    /// Under what needs somebody, while Today is from before.
    var todayNeedsYouFooter: String? {
        guard dailyOperationsAreStale, let today = dailyOperations else { return nil }
        return (today.actions.contains { todayInteractionPolicy.canOpen($0.target) } ? "You can still open these. " : "") + beforeAnythingCanChange
    }

    /// Beside In Progress.
    var todayInProgressDetail: String {
        guard dailyOperationsAreStale else { return "What your computer is doing now. Tap one to follow it." }
        return "What your computer was doing when it last answered." + (todayInteractionPolicy.canInspectOperation ? " Tap one to open it." : "")
    }

    /// Why something from before was not updated since.
    var lastKnownReason: String {
        switch standing {
        case .notPaired: return "Pair again to update it."
        case .away: return "Your computer has not answered since."
        case .asking, .answers: return "It was not updated since."
        case .tooOld: return "SideLink on your computer is too old to update it."
        }
    }

    var todayCommandsUnavailableReason: String? {
        switch standing {
        case .notPaired: return "You cannot renew from here, because this device is not paired. Pair again in Settings."
        case .tooOld: return Self.updateTheComputer
        case .away: return "You cannot renew from here, because your computer does not answer. What you see may be out of date."
        case .asking, .answers:
            if dailyOperationsAreStale { return "What you see is out of date. Pull down to refresh, then you can renew." }
            return isLoading ? "Wait until your computer is done with your last request." : nil
        }
    }

    // MARK: Both

    /// What has to happen while something from before is shown.
    var beforeAnythingCanChange: String {
        switch standing {
        case .notPaired: return "Pair again before you can change something."
        case .away: return "Your computer has to answer before you can change something."
        case .asking, .answers: return "Refresh it before you change something."
        case .tooOld: return "SideLink on your computer has to be updated before you can change something."
        }
    }

    /// Beside why something could not be updated. Only silence has to do with the network.
    var problemImage: String { standing == .away ? "wifi.exclamationmark" : "exclamationmark.circle" }

    // MARK: Activity

    var activityNotice: ComputerNotice {
        let wasRead = activityLastSyncedAt != nil
        if hasCurrentActivitySnapshot {
            return ComputerNotice(
                title: "Up to date",
                detail: "Your computer answered. What may be out of date says so.",
                tone: .success,
                systemImage: "checkmark.circle.fill",
                checked: LastChecked(activityLastSyncedAt)
            )
        }
        if standing == .tooOld { return tooOldNotice }
        if isReadingActivity, !wasRead { return askingNotice }
        if wasRead || !operationJobsById.isEmpty {
            return fromBeforeNotice(
                operationJobsById.isEmpty ? lastKnownReason : "You can look at everything. \(beforeAnythingCanChange)",
                checked: LastChecked(activityLastSyncedAt)
            )
        }
        switch standing {
        case .notPaired:
            return ComputerNotice(title: "Not paired", detail: "Pair in Settings to see what your computer does.", tone: .neutral, systemImage: "link.badge.plus", badge: "Not checked")
        case .answers where activityError != nil:
            return ComputerNotice(title: "Activity did not load", detail: "Your computer answers. Refresh to try again.", tone: .neutral, systemImage: "exclamationmark.circle", badge: "Not checked")
        case .asking, .answers, .tooOld:
            return askingNotice
        case .away:
            return ComputerNotice(
                title: "Out of reach",
                detail: "Refresh when your computer is on and on the same network.",
                tone: .neutral,
                systemImage: "wifi.exclamationmark",
                badge: "Not checked"
            )
        }
    }

    /// What is wrong, where the top of Activity does not say it already.
    var activityProblem: String? { standing == .tooOld ? nil : activityError }

    /// Without a pairing and with an older computer the top says everything, and to try again cannot help.
    var activityShowsThatItIsEmpty: Bool { operationActivity.isEmpty && standing != .tooOld && standing != .notPaired }

    // MARK: Above Install, and for a task

    /// Why nothing can be sent for a task. What the computer said about itself before counts only while it answers.
    var jobCommandsUnavailableReason: String? {
        let tooOld = "Update SideLink on your computer to do this from here."
        switch standing {
        case .notPaired: return "Pair with your computer again to do this from here."
        case .asking, .away: return Self.waitingForComputer
        case .tooOld: return tooOld
        case .answers:
            if supportsExactJobCommandPreconditions { return nil }
            return dailyOperations == nil ? dailyOperationsError ?? Self.askingComputer : tooOld
        }
    }

    /// When it answers, it has said why this is missing, or will in a moment.
    func whyNotKnown(_ thing: LoadedThing) -> String {
        standing == .answers ? loadState(thing).problem ?? Self.askingComputer : Self.waitingForComputer
    }
}
