import SwiftUI
import XCTest
@testable import SidelinkHelper

/// Every state the phone can be in with its computer, played as it really happens, and what each page then says. The
/// sentences stand in `tests/phone-pages.md`, for people to read.
@MainActor
final class WhatThePagesSayTests: XCTestCase {
    private struct State {
        let name: String
        /// What is up to date then. Nothing else may say that it is.
        var isCurrent = false
        /// Where the other pages say the same as in a state above.
        var isOnlyAboutToday = false
        let play: @MainActor () async throws -> HelperViewModel
    }

    private var models: [HelperViewModel] = []
    private var underWay: [Task<Void, Never>] = []
    private var held: [StandInComputer] = []

    override func tearDown() async throws {
        for model in models {
            model.invalidate()
            model.clearPairing()
        }
        for computer in held { for call in ["GET status", "GET config", "GET accounts", "GET ipas"] { await computer.release(call) } }
        for task in underWay { await task.value }
        UserDefaults.standard.removeObject(forKey: LastKnownAutomaticRenewal.key)
    }

    // MARK: - The states

    private func open(_ computer: any AnyComputer, isPaired: Bool = true) -> HelperViewModel {
        let model = isPaired ? pairedModel(computer) : unpairedModel(computer)
        models.append(model)
        return model
    }

    private func newComputer() async -> StandInComputer {
        let computer = StandInComputer()
        await computer.answer("GET accounts", .data("[\(StandInComputer.account("one"))]"))
        await computer.answer("GET devices", .data("[\(StandInComputer.device("a", "iPhone"))]"))
        return computer
    }

    private func computerWithATask() async -> StandInComputer {
        let computer = await newComputer()
        await computer.answer("GET jobs", .data("[\(StandInComputer.job("job-1", "completed"))]"))
        return computer
    }

    /// Everything was loaded, and then something happens.
    private func loaded(today: String? = nil, _ then: (StandInComputer, HelperViewModel) async throws -> Void = { _, _ in }) async throws -> HelperViewModel {
        let computer = await computerWithATask()
        if let today { await computer.answer("GET today", .data(today)) }
        let model = open(computer)
        await model.refreshAll()
        try await then(computer, model)
        return model
    }

    private func older(hasTasks: Bool = true, _ then: (PublicComputer, HelperViewModel) async -> Void = { _, _ in }) async throws -> HelperViewModel {
        let computer = try PublicComputer(hasLogin: true)
        if !hasTasks { await computer.hasNoTasks() }
        let model = open(computer)
        await model.refreshAll()
        await then(computer, model)
        return model
    }

    private func goesAway(_ computer: StandInComputer, _ model: HelperViewModel) async {
        await computer.goAway()
        await model.refreshAll()
    }

    private func endsThePairing(_ computer: StandInComputer, _ model: HelperViewModel) async {
        for call in ["GET today", "GET config"] { await computer.answer(call, .refusal(401, "Pair again with your computer.")) }
        await model.refreshDailyOperations()
    }

    /// What Today can have in it. `target` is where the one thing leads that needs somebody.
    private func today(needsYouAt target: String? = nil, isWorking: Bool = false, isDue: Bool = false) -> String {
        let action = target.map { #"{"id":"a","title":"Something needs you","detail":"","action":"Open","tone":"warning","target":\#($0)}"# } ?? ""
        let task = #"{"jobId":"job-1","title":"Made-Up App","detail":"","status":"running","operation":"renewal","revision":1,"currentStep":null,"appName":"Made-Up App","deviceName":"iPhone","updatedAt":"2026-07-20T12:01:00.000Z","eligibleCommands":[],"target":{"kind":"job","jobId":"job-1"}}"#
        let due = #"{"installedAppId":"x","appName":"Made-Up App","deviceName":"iPhone","expiresAt":"2099-01-01T00:00:00.000Z","daysRemaining":1,"expired":false,"recoveryInFlight":false,"target":{"kind":"installed","installedAppId":"x"}}"#
        return """
        {"schemaVersion":1,"jobCommandPreconditionVersion":1,"generatedAt":"2026-07-20T12:00:00.000Z","headline":"","summary":"","actions":[\(action)],"operations":[\(isWorking ? task : "")],
         "expiryPressure":[\(isDue ? due : "")],"expiryHorizonDays":2,"quotaPressure":[],"quotaAvailability":"available","recentOutcomes":[],
         "fleet":{"accounts":{"active":1,"total":1},"devices":{"online":1,"detected":1,"paired":1,"managed":1},"apps":{"active":1,"total":1},"library":{"total":1}},
         "readiness":{"status":"ready","issues":[],"helperPairing":"paired"}}
        """
    }

    private func somethingElse(_ model: HelperViewModel) async throws {
        _ = await model.readAccounts(for: try XCTUnwrap(model.currentPairingIdentity()))
    }

    private func states() -> [State] {
        [
            State(name: "Not paired yet") {
                let model = self.open(StandInComputer(), isPaired: false)
                await model.refreshAll()
                return model
            },
            State(name: "The first question is on its way") {
                let computer = StandInComputer()
                await computer.hold("GET status")
                await computer.hold("GET config")
                await computer.hold("GET accounts")
                await computer.hold("GET ipas")
                let model = self.open(computer)
                self.held.append(computer)
                self.underWay.append(Task { await model.refreshAll() })
                try await self.eventually("it asks") { await computer.count("GET ipas") == 1 }
                return model
            },
            State(name: "It has never answered") {
                let computer = StandInComputer()
                await computer.goAway()
                let model = self.open(computer)
                await model.refreshAll()
                await model.refreshOperationActivity()
                return model
            },
            State(name: "It answers, and only Today and Activity do not load") {
                let computer = await self.newComputer()
                for call in ["GET today", "GET jobs"] { await computer.answer(call, .refusal(400, "Not now.")) }
                let model = self.open(computer)
                await model.refreshAll()
                return model
            },
            State(name: "It answers, and nothing loads") {
                let computer = StandInComputer()
                await computer.die()
                let model = self.open(computer)
                await model.refreshAll()
                await model.refreshOperationActivity()
                return model
            },
            State(name: "All is loaded", isCurrent: true) { try await self.loaded() },
            State(name: "All was loaded, then it does not answer") {
                try await self.loaded { computer, model in
                    await computer.goAway()
                    await model.refreshAll()
                    await model.refreshOperationActivity()
                }
            },
            State(name: "All was loaded, then it does not answer something else") {
                try await self.loaded { computer, model in
                    await computer.goAway()
                    try await self.somethingElse(model)
                }
            },
            State(name: "The same, and something else is answered since") {
                try await self.loaded { computer, model in
                    await computer.goAway()
                    try await self.somethingElse(model)
                    await computer.comeBack()
                    try await self.somethingElse(model)
                }
            },
            State(name: "All was loaded, then Today and Activity do not load") {
                try await self.loaded { computer, model in
                    for call in ["GET today", "GET jobs"] { await computer.answer(call, .refusal(400, "Not now.")) }
                    await model.refreshAll()
                }
            },
            State(name: "All was loaded, then an older SideLink is there") {
                try await self.loaded { computer, model in
                    await computer.answer("GET today", .refusal(401, "Authentication required"))
                    await model.refreshAll()
                }
            },
            State(name: "Too old, with tasks") { try await self.older { await $1.refreshOperationActivity() } },
            State(name: "Too old, without a task") { try await self.older(hasTasks: false) { await $1.refreshOperationActivity() } },
            State(name: "Too old, then it does not answer") {
                try await self.older { computer, model in
                    await computer.goAway()
                    await model.refreshAll()
                    await model.refreshOperationActivity()
                }
            },
            State(name: "Too old, away, then updated, and somebody opens Activity", isCurrent: true) {
                try await self.older { computer, model in
                    await computer.goAway()
                    await model.refreshAll()
                    await computer.update()
                    await model.refreshOperationActivity()
                }
            },
            State(name: "All was loaded, then the pairing has ended") {
                try await self.loaded { await self.endsThePairing($0, $1) }
            },
        ] + [
            ("A task needs you", today(needsYouAt: #"{"kind":"job","jobId":"job-1"}"#)),
            ("An Apple Account needs you", today(needsYouAt: #"{"kind":"settings"}"#)),
            ("A task is under way", today(isWorking: true)),
            ("An app is due", today(isDue: true)),
        ].flatMap { what, today in
            [
                State(name: what, isCurrent: true, isOnlyAboutToday: true) { try await self.loaded(today: today) },
                State(name: "\(what), then it does not answer", isOnlyAboutToday: true) { try await self.loaded(today: today) { await self.goesAway($0, $1) } },
                State(name: "\(what), then the pairing has ended", isOnlyAboutToday: true) { try await self.loaded(today: today) { await self.endsThePairing($0, $1) } },
            ]
        }
    }

    // MARK: - What the pages say

    private func says(_ notice: ComputerNotice) -> String {
        let checked: String
        switch notice.checked {
        case .at: checked = "Last checked, with the time."
        case .never: checked = "Not checked yet."
        case .notKnown: checked = "Time unknown."
        case .unsaid: checked = ""
        }
        return [notice.title + (notice.badge.map { " [\($0)]" } ?? "."), notice.detail, checked].filter { !$0.isEmpty }.joined(separator: " ")
    }

    private func pages(_ model: HelperViewModel, isOnlyAboutToday: Bool = false) -> [(page: String, says: String)] {
        let snapshot = model.dailyOperations
        let isStale = model.dailyOperationsAreStale
        let task = model.operationJobsById.values.first
        return [
            ("Settings", model.hostConnectionLabel),
            ("The switch for automatic renewal", model.automaticRenewalDoubt?.words ?? "Can be used."),
            ("Today, top", snapshot != nil ? (isStale ? "From before. \(model.lastKnownReason)" : "As it is.") : model.todayOnlyNeedsAnUpdate ? "Update SideLink on Your Computer" : "Your Apps"),
            ("Today, under that", model.todaySummary),
            ("Today, in place of the apps", snapshot != nil || model.todayOnlyNeedsAnUpdate ? "" : "\(model.todayMissing.title). \(model.todayMissing.detail)"),
            ("Today, what went wrong", snapshot == nil ? "" : model.dailyOperationsError ?? ""),
            ("Today, Your Computer", says(model.todayNotice)),
            ("Today, whether the setup is fine", snapshot != nil && !isStale ? "Setup is fine. Your computer says it is paired." : ""),
            ("Today, under Needs You", model.todayNeedsYouFooter ?? ""),
            ("Today, beside In Progress", snapshot?.operations.isEmpty == false ? model.todayInProgressDetail : ""),
            ("Today, Renew Now", snapshot == nil ? "" : model.todayCommandsUnavailableReason ?? "Can be used."),
            ("Activity, top", says(model.activityNotice)),
            ("Activity, what went wrong", model.activityProblem ?? ""),
            ("Activity, in place of the tasks", inPlaceOfTheTasks(model)),
            ("Activity, a task", task.map { model.activityAuthorityState(for: $0) == .current ? "As it is." : model.activityAuthorityState(for: $0).label + "." } ?? ""),
            ("Above Install", model.installReadinessMessage ?? "Can be used."),
            ("Cancel and the code of a task", model.jobCommandsUnavailableReason ?? task.flatMap(model.whyNothingCanBeSent) ?? "Can be used."),
            ("The symbol beside a problem", model.problemImage.contains("wifi") ? "Wi-Fi" : "No Wi-Fi"),
        ].filter { !$0.1.isEmpty && (!isOnlyAboutToday || $0.0.hasPrefix("Today")) }
    }

    private func inPlaceOfTheTasks(_ model: HelperViewModel) -> String {
        guard model.activityShowsThatItIsEmpty else { return "" }
        switch model.loadState(.activity) {
        case .loading: return "Loading"
        case .loaded: return "Nothing Yet"
        case .failed, .stale: return "Try Again"
        }
    }

    /// What the table has for this page, and not what the app makes of it. Nil when the page says nothing there.
    private func written(_ state: State, _ page: String) throws -> String? {
        let start = "| \(state.name) | \(page) | "
        return try table().first { $0.hasPrefix(start) }.map { String($0.dropFirst(start.count).dropLast(2)) }
    }

    private func table() throws -> [String] {
        let file = URL(fileURLWithPath: #filePath).appendingPathComponent("../../../../tests/phone-pages.md").standardizedFileURL
        return try String(contentsOf: file, encoding: .utf8).split(separator: "\n").map(String.init).filter { $0.hasPrefix("| ") && !$0.hasPrefix("| State") && !$0.hasPrefix("| ---") }
    }

    func testTheTableIsWhatThePagesSay() async throws {
        var said: [String] = []
        for state in states() {
            let model = try await state.play()
            said += pages(model, isOnlyAboutToday: state.isOnlyAboutToday).map { "| \(state.name) | \($0.page) | \($0.says) |" }
        }
        let table = try table()
        for line in said where !table.contains(line) { XCTFail("Not in the table: \(line)") }
        for line in table where !said.contains(line) { XCTFail("Only in the table: \(line)") }
        XCTAssertEqual(table, said)
    }

    // MARK: - What never stands together

    private func assertNoContradiction(_ model: HelperViewModel, isCurrent: Bool, _ what: String) {
        let all = pages(model).map(\.says)
        for notice in [model.todayNotice, model.activityNotice] {
            if notice.badge == "Not checked" || notice.badge == "Checking" { XCTAssertEqual(notice.checked, .never, "\(what): \(notice)") }
            if notice.checked == .never { XCTAssertTrue(["Not checked", "Checking"].contains(notice.badge), "\(what): \(notice)") }
            XCTAssertEqual(notice.tone == .success, isCurrent, "\(what): \(notice)")
        }
        XCTAssertEqual(model.hasCurrentActivitySnapshot, isCurrent, what)
        XCTAssertEqual(!model.dailyOperationsAreStale, isCurrent, what)
        for task in model.operationJobsById.values { XCTAssertEqual(model.activityAuthorityState(for: task) == .current, isCurrent, what) }
        XCTAssertFalse(all.contains { $0.contains("Only Today") }, "\(what): nobody has looked whether the rest is there")

        let ofTheNetwork = all.filter { text in ["on and on the same network", "each your computer", "Out of reach", "not answer", "has to answer"].contains { text.contains($0) } }
        // By what has really happened, and not by what the app makes of it.
        let hasHeard = !model.contact.hasHeardNothingYet
        if model.isPaired, !hasHeard {
            // Nobody knows yet, so it may say what can be wrong, and nothing more.
            XCTAssertEqual(ofTheNetwork.filter { !$0.contains("If this stays") }, [], what)
            XCTAssertFalse(model.problemImage.contains("wifi"), what)
        } else if model.isPaired, model.computer == .notReached {
            XCTAssertFalse(all.contains { $0.contains("omputer answer") }, "\(what): \(all)")
        } else {
            XCTAssertEqual(ofTheNetwork, [], what)
            XCTAssertFalse(model.problemImage.contains("wifi"), what)
        }
        if !model.isPaired {
            XCTAssertFalse(all.contains { $0.contains("omputer answer") || $0.contains("too old") || $0.contains("same network") }, "\(what): \(all)")
            XCTAssertFalse(all.contains { $0.contains("Tap ") || $0.contains("You can follow") }, "\(what), nothing of that works: \(all)")
        }
        if !isCurrent {
            XCTAssertFalse(all.contains { $0.contains("Tap Renew Now") }, "\(what), it is off: \(all)")
            XCTAssertFalse(all.contains { $0.contains("follow it below") || $0.contains("one to follow") || $0.contains("Nothing needs you") }, "\(what), nothing new comes: \(all)")
        }
        if model.computer != .tooOld { XCTAssertFalse(all.contains { $0.contains("too old") || $0.contains("Update needed") }, "\(what): \(all)") }
    }

    func testNoTwoSentencesContradictEachOther() async throws {
        for state in states() {
            let model = try await state.play()
            assertNoContradiction(model, isCurrent: state.isCurrent, state.name)
        }
    }

    /// Every way the last questions can have ended, with everything that can be there from before.
    func testNoneDoWithAnythingThatIsThereFromBefore() async throws {
        for hasTask in [true, false] { for knowsToday in [true, false] { for todayFailed in [true, false] { for activityFailed in [true, false] { for state in ComputerState.allCases {
            let model = hasTask ? try await loaded() : open(StandInComputer())
            if !hasTask { await model.refreshAll() }
            if !knowsToday { model.dailyOperations = nil }
            model.dailyOperationsError = todayFailed ? "Not now." : nil
            if activityFailed { model.markNotLoaded(.activity, because: "Not now.") }
            model.lastQuestionEnded(.notReached)
            model.lastQuestionEnded(state)
            assertNoContradiction(model, isCurrent: false, "\(state), a task: \(hasTask), Today: \(knowsToday), failed: \(todayFailed), \(activityFailed)")
        } } } } }
    }

    // MARK: - Drawn

    /// The pages themselves, in every state. What the table says is there, and nothing that belongs to another state.
    func testThePagesShowIt() async throws {
        for state in states() where state.name != "The first question is on its way" {
            let model = try await state.play()
            let today = try ScreenReader(TodayTab(model: model, onNavigate: { _ in }))
            try await today.settle()
            check(today.texts(), shows: model.todayNotice, "Today, \(state.name)")
            let drawn = today.texts()
            if model.dailyOperations != nil, !state.isCurrent { XCTAssertTrue(drawn.contains { $0.contains(model.lastKnownReason) }, "\(state.name): \(drawn)") }
            // By the table and by the state, and not by what the page itself goes by.
            XCTAssertEqual(drawn.contains { $0.contains("Your computer says it is paired") }, state.isCurrent, "\(state.name): \(drawn)")
            for (page, sign) in [("Today, under that", ""), ("Today, under Needs You", "You can still open these"), ("Today, beside In Progress", "Tap one")] {
                let words = try written(state, page)
                if let words { XCTAssertTrue(drawn.contains { $0.contains(words) }, "\(state.name), \(words): \(drawn)") }
                if !sign.isEmpty { XCTAssertEqual(drawn.contains { $0.contains(sign) }, words?.contains(sign) == true, "\(state.name), \(sign): \(drawn)") }
            }
            today.close()

            guard !state.isOnlyAboutToday else { continue }
            // To open it asks again, so this is what stands there afterwards.
            let activity = try ScreenReader(NavigationStack { ActivityView(model: model) })
            try await activity.settle()
            check(activity.texts(), shows: model.activityNotice, "Activity, \(state.name)")
            let instead = try written(state, "Activity, in place of the tasks")
            for words in ["Nothing Yet", "Try Again"] {
                XCTAssertEqual(activity.texts().contains { $0.hasPrefix(words) }, instead == words, "\(state.name), \(words): \(activity.texts())")
            }
            activity.close()
        }
    }

    private func check(_ texts: [String], shows notice: ComputerNotice, _ what: String) {
        // Title, badge, words and time are read as one.
        let strip = texts.first { $0.hasPrefix(notice.title) && $0.contains(notice.detail) }
        guard let strip else { return XCTFail("\(what): \(notice) is not in \(texts)") }
        XCTAssertEqual(strip.contains("Not checked yet"), notice.checked == .never, "\(what): \(strip)")
        let hasTime: Bool
        if case .at = notice.checked { hasTime = true } else { hasTime = false }
        XCTAssertEqual(strip.contains("Last checked"), hasTime, "\(what): \(strip)")
        if let badge = notice.badge { XCTAssertTrue(strip.contains(badge), "\(what): \(strip)") }
    }
}
