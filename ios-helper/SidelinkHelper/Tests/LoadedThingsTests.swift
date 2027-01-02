import SwiftUI
import XCTest
@testable import SidelinkHelper

/// Empty is not the same as not loaded, and a zero neither.
@MainActor
final class LoadedThingsTests: XCTestCase {
    private typealias Thing = (thing: LoadedThing, call: String, full: String, count: @MainActor (HelperViewModel) -> Int, read: @MainActor (HelperViewModel) async -> Void)

    private static let appId = #"{"id":"i","accountId":"one","teamId":"T","bundleId":"com.example.app","name":"Made-Up App","originalBundleId":"com.example.app","createdAt":"","inUse":false}"#
    private static let certificate = #"{"id":"c","accountId":"one","teamId":"T","serialNumber":"1","commonName":"Made-up certificate","expiresAt":"2099-01-01T00:00:00.000Z","createdAt":""}"#
    private static let line = #"{"id":"l","level":"warn","code":"MADE_UP","message":"Something happened","at":"2026-07-20T12:00:00.000Z"}"#

    private static let things: [Thing] = [
        (.accounts, "GET accounts", "[\(StandInComputer.account("one"))]", { $0.accounts.count }, { await $0.refreshAllSilently() }),
        (.devices, "GET devices", "[\(StandInComputer.device("a", "Test iPhone"))]", { $0.devices.count }, { await $0.refreshAllSilently() }),
        (.files, "GET ipas", "[\(StandInComputer.file("file"))]", { $0.ipas.count }, { await $0.refreshAllSilently() }),
        (.apps, "GET apps", "[\(StandInComputer.app("app", on: "a"))]", { $0.installedApps.count }, { await $0.refreshAllSilently() }),
        (.sources, "GET sources", "[\(StandInComputer.source("Example", apps: StandInComputer.sourceApp(version: "1.0")))]", { $0.sourceCatalogs.count }, { await $0.refreshSourceCatalogs() }),
        (.appIds, "GET app-ids", "[\(appId)]", { $0.appIds.count }, { await $0.loadAppIds() }),
        (.certificates, "GET certificates", "[\(certificate)]", { $0.certificates.count }, { await $0.loadCertificates() }),
        (.logs, "GET logs", "[\(line)]", { $0.helperLogs.count }, { await $0.loadHelperLogs() }),
        (.activity, "GET jobs", "[\(StandInComputer.job("job", "completed"))]", { $0.operationJobsById.count }, { await $0.refreshOperationActivity() }),
    ]

    func testEachListKnowsWhetherItLoaded() async throws {
        for (thing, call, full, count, read) in Self.things {
            let computer = StandInComputer()
            let model = pairedModel(computer)
            defer { model.clearPairing() }
            XCTAssertEqual(model.loadState(thing), .loading, call)

            await computer.answer(call, .refusal(400, "Not now."))
            await read(model)
            XCTAssertNotNil(model.loadState(thing).problem, call)
            XCTAssertFalse(model.loadState(thing).isKnown, call)
            XCTAssertEqual(model.loadState(thing).number(0), "–", call)

            await computer.answer(call, .data("[]"))
            await read(model)
            XCTAssertEqual(model.loadState(thing), .loaded, call)
            XCTAssertEqual(model.loadState(thing).number(0), "0", call)

            await computer.answer(call, .data(full))
            await read(model)
            XCTAssertEqual(count(model), 1, call)

            await computer.answer(call, .refusal(400, "Not now."))
            await read(model)
            XCTAssertEqual(count(model), 1, "\(call): what was known stays")
            XCTAssertNotNil(model.loadState(thing).problem, call)
            XCTAssertTrue(model.loadState(thing).isKnown, call)
            XCTAssertEqual(model.loadState(thing).number(0), "–", "\(call): an old zero says nothing about now")

            // Another computer, or the same one again.
            model.replacePairingIdentity(baseURL: "http://127.0.0.1:4010", token: "another-token")
            XCTAssertEqual(count(model), 0, call)
            XCTAssertEqual(model.loadState(thing), .loading, call)
            model.clearPairing()
            if thing.needsPairing { XCTAssertFalse(model.loadState(thing).isKnown, call) }
        }
    }

    /// A newer computer says that it could not look for devices, and what helps. Its status names none then, without a reason.
    func testDevicesTheComputerCouldNotLookForAreNotGone() async throws {
        let computer = StandInComputer()
        let words = "Your computer could not look for devices. On Windows it needs iTunes from Apple."
        let couldNotLook = StandInComputer.Answer.refusal(422, words)
        await computer.answer("GET accounts", .data("[\(StandInComputer.account("one"))]"))
        await computer.answer("GET devices", couldNotLook)
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await model.refreshAll()
        XCTAssertEqual(model.loadState(.devices), .failed(words))
        XCTAssertEqual(model.installReadinessMessage, words)
        XCTAssertEqual(model.loadProblem, words)
        let saidNothingKnown = try await settings(model)
        XCTAssertTrue(saidNothingKnown.contains { $0.contains(words) } && saidNothingKnown.contains("Try Again"), "\(saidNothingKnown)")

        await computer.answer("GET devices", .data("[\(StandInComputer.device("a", "Test iPhone"))]"))
        await model.refreshAll()
        XCTAssertEqual(model.loadState(.devices), .loaded)
        await computer.answer("GET devices", couldNotLook)
        await model.refreshAll()
        XCTAssertEqual(model.devices.map(\.name), ["Test iPhone"])
        XCTAssertEqual(model.loadState(.devices), .stale(words))
        let saidOutOfDate = try await settings(model)
        XCTAssertTrue(saidOutOfDate.contains { $0.contains("out of date") && $0.contains(words) } && saidOutOfDate.contains("Test iPhone"), "\(saidOutOfDate)")

        // An older one sends an empty list for both.
        await computer.answer("GET devices", .data("[]"))
        await model.refreshAll()
        XCTAssertEqual(model.installReadinessMessage, "Connect a device to your computer first")
    }

    func testTheRoomOnTheDeviceIsNotCountedFromAnOldEmptyList() async throws {
        let computer = StandInComputer()
        let config = try JSONSerialization.data(withJSONObject: CaptureFixture.config())
        await computer.answer("GET config", .data(String(decoding: config, as: UTF8.self)))
        await computer.answer("GET accounts", .data("[\(StandInComputer.account("one"))]"))
        await computer.answer("GET devices", .data("[\(StandInComputer.device("a", "Test iPhone"))]"))
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        for (apps, used) in [("[]", nil), ("[\(StandInComputer.app("x", on: "a"))]", 1)] as [(String, Int?)] {
            await computer.answer("GET apps", .data(apps))
            await model.refreshAll()
            XCTAssertEqual(model.freeAppsOnSelectedDevice?.used, used ?? 0)
            await computer.answer("GET apps", .refusal(400, "Not now."))
            await model.refreshAll()
            XCTAssertEqual(model.freeAppsOnSelectedDevice?.used, used)
        }
    }

    private func settings(_ model: HelperViewModel) async throws -> [String] {
        let screen = try ScreenReader(SettingsTab(model: model, permissions: .shared))
        defer { screen.close() }
        try await screen.settle()
        return screen.texts()
    }

    func testTheTrustedListKeepsWhatTheComputerSaid() async throws {
        let computer = StandInComputer()
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await computer.answer("GET trusted-sources", .data(#"[{"id":"r","name":"Only on the Computer","url":"https://example.com/remote.json"}]"#))
        await model.refreshTrustedSources()
        XCTAssertTrue(model.trustedSources.contains { $0.id == "r" })
        await computer.answer("GET trusted-sources", .refusal(400, "Not now."))
        await model.refreshTrustedSources()
        XCTAssertTrue(model.trustedSources.contains { $0.id == "r" })
        XCTAssertEqual(model.loadState(.trustedSources), .stale("Not now."))
    }

    func testSourcesThatAllFailedAreNoProofThatThereAreNone() async throws {
        let computer = StandInComputer()
        let model = unpairedModel(computer)
        await model.refreshSourceCatalogs()
        XCTAssertNotNil(model.loadState(.sources).problem)

        let paired = pairedModel(computer)
        defer { paired.clearPairing() }
        await computer.answer("GET sources", .data(#"[{"id":"s","name":"Example","url":"https://example.com/s.json","enabled":true,"isBuiltIn":false,"appCount":0,"createdAt":"","cachedManifest":null}]"#))
        await paired.refreshSourceCatalogs()
        XCTAssertNotNil(paired.loadState(.sources).problem)
    }

    /// The task is there and only its log is not.
    func testTheLogOfATaskSaysWhenItDidNotLoad() async throws {
        let computer = StandInComputer()
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await computer.answer("GET jobs/one", .data(StandInComputer.job("one", "completed")))
        await computer.answer("GET jobs/one/logs", .refusal(400, "Not now."))
        await computer.answer("GET jobs/two", .data(StandInComputer.job("two", "completed")))
        await computer.answer("GET jobs/two/logs", .data("[]"))

        await model.openDailyOperation(jobId: "one")
        XCTAssertEqual(model.presentedInstallJob?.id, "one")
        XCTAssertEqual(model.loadState(.taskLog(jobId: "one")), .failed("Not now."))

        await model.openDailyOperation(jobId: "two")
        XCTAssertEqual(model.loadState(.taskLog(jobId: "two")), .loaded)
        XCTAssertEqual(model.loadState(.taskLog(jobId: "one")), .failed("Not now."))

        // The computer does not even give the task any more. The empty log of before says nothing about now.
        await computer.answer("GET jobs/two", .refusal(400, "Not now."))
        await model.openDailyOperation(jobId: "two")
        XCTAssertEqual(model.loadState(.taskLog(jobId: "two")), .stale("Not now."))

        // Somebody asked for the log alone while the task did not come. That was asked for later.
        await computer.hold("GET jobs/two")
        let opening = Task { await model.openDailyOperation(jobId: "two") }
        try await eventually("the task is asked for") { await computer.count("GET jobs/two") == 3 }
        try await eventually("its log is here") { model.loadState(.taskLog(jobId: "two")) == .loaded }
        _ = await model.refreshActiveInstallLogs(jobId: "two")
        await computer.answerHeld(3, of: "GET jobs/two", .refusal(400, "Not now."))
        await opening.value
        XCTAssertEqual(model.loadState(.taskLog(jobId: "two")), .loaded)
        await computer.release("GET jobs/two")

        await model.openDailyOperation(jobId: "one")
        await computer.answer("GET jobs/one/logs", .data(#"[{"id":"x","jobId":"one","level":"info","message":"A line","at":"2026-07-20T12:00:00.000Z"}]"#))
        await model.reloadPresentedLog()
        XCTAssertEqual(model.loadState(.taskLog(jobId: "one")), .loaded)
        XCTAssertEqual(model.presentedInstallLogs.map(\.message), ["A line"])
    }

    // MARK: - Every page

    /// What a page says only because there is really nothing. Worked out from two drawings of it, so a new empty text
    /// or a new zero is found without being named here.
    func testNoPageSaysEmptyOrZeroBeforeItKnows() async throws {
        // How old an answer is does not say that there is nothing.
        let noClaim: Set<String> = ["This may be out of date. Refresh it before you do anything here."]
        let pages: [(name: String, page: @MainActor (HelperViewModel) -> AnyView)] = [
            ("Installed", { AnyView(InstalledTab(model: $0)) }),
            ("Search", { AnyView(SearchTab(model: $0)) }),
            ("Sources", { AnyView(SourcesTab(model: $0)) }),
            ("Trusted sources", { model in AnyView(NavigationStack { TrustedSourcesView(model: model) }) }),
            ("Settings", { AnyView(SettingsTab(model: $0, permissions: .shared)) }),
            ("App IDs", { model in AnyView(NavigationStack { AppIDsView(model: model) }) }),
            ("Certificates", { model in AnyView(NavigationStack { CertificatesView(model: model) }) }),
            ("Logs", { model in AnyView(NavigationStack { LogsView(model: model) }) }),
            ("Activity", { model in AnyView(NavigationStack { ActivityView(model: model) }) }),
            ("Today", { AnyView(TodayTab(model: $0, onNavigate: { _ in })) }),
            ("Install sheet", { model in AnyView(InstallConsoleSheet(model: model).task { await model.openDailyOperation(jobId: "job") }) }),
        ]
        for (name, page) in pages {
            let nothing = StandInComputer()
            await nothing.answer("GET jobs/job", .data(StandInComputer.job("job", "completed")))
            await nothing.answer("GET jobs/job/logs", .data("[]"))
            await nothing.answer("GET certificates", .data("[]"))
            await nothing.answer("GET logs", .data("[]"))
            let emptyModel = pairedModel(nothing)
            defer { emptyModel.clearPairing() }
            let saidWhenEmpty = try await read(page, model: emptyModel)

            let full = await fullComputer()
            let fullModel = pairedModel(full)
            defer { fullModel.clearPairing() }
            let saidWhenFull = try await read(page, model: fullModel)
            // A number other than zero is no claim that there is nothing.
            let onlyWhenEmpty = Set(saidWhenEmpty).subtracting(saidWhenFull).subtracting(noClaim).filter { Int($0) ?? 0 == 0 }
            if name != "Trusted sources" {
                XCTAssertFalse(onlyWhenEmpty.isEmpty, "\(name): nothing tells the two apart, so this proves nothing. \(saidWhenEmpty)")
            }

            // The same computer does not answer any more.
            await full.die()
            let saidWhenStale = try await read(page, model: fullModel)
            XCTAssertEqual(onlyWhenEmpty.intersection(saidWhenStale), [], "\(name), out of date")

            // There was nothing when it last answered. Only Today says so later too, with the time of that answer.
            if name != "Today" {
                await nothing.die()
                let saidLongAfter = try await read(page, model: emptyModel)
                XCTAssertEqual(onlyWhenEmpty.intersection(saidLongAfter), [], "\(name), empty and out of date")
            }

            let dead = StandInComputer()
            await dead.die()
            let saidWhenDead = try await read(page, from: dead)
            XCTAssertEqual(onlyWhenEmpty.intersection(saidWhenDead), [], "\(name), not loaded")

            let silent = StandInComputer()
            await silent.stayUnresponsive()
            let saidWhileLoading = try await read(page, from: silent)
            XCTAssertEqual(onlyWhenEmpty.intersection(saidWhileLoading), [], "\(name), loading")

            let unpaired = unpairedModel(dead)
            await unpaired.refreshAll()
            let saidWithoutAPairing = try await read(page, model: unpaired)
            XCTAssertEqual(onlyWhenEmpty.intersection(saidWithoutAPairing), [], "\(name), not paired")
        }
    }

    /// The word above a number may shrink to seven tenths. What is longer ends in dots.
    func testNoWordAboveANumberIsCutOff() async throws {
        let model = pairedModel(await fullComputer())
        defer { model.clearPairing() }
        await model.refreshAll()
        let font = UIFont.systemFont(ofSize: UIFont.preferredFont(forTextStyle: .caption2).pointSize, weight: .semibold)
        let pages = [
            AnyView(InstalledTab(model: model)), AnyView(NavigationStack { AppIDsView(model: model) }),
            AnyView(NavigationStack { CertificatesView(model: model) }), AnyView(NavigationStack { LogsView(model: model) }),
            AnyView(SearchTab(model: model)), AnyView(SourcesTab(model: model)), AnyView(SettingsTab(model: model, permissions: .shared)),
        ]
        for page in pages {
            let screen = try ScreenReader(page)
            defer { screen.close() }
            try await screen.settle()
            let words = screen.places().filter { $0.text == $0.text.uppercased() && $0.text.contains(where: \.isLetter) }
            XCTAssertGreaterThan(words.count, 1)
            for (word, frame) in words {
                let needed = (word as NSString).size(withAttributes: [.font: font, .kern: 1]).width * 0.7
                XCTAssertGreaterThanOrEqual(frame.width, needed - 1, word)
            }
        }
    }

    private func read(_ page: @MainActor (HelperViewModel) -> AnyView, from computer: StandInComputer) async throws -> [String] {
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        return try await read(page, model: model)
    }

    private func read(_ page: @MainActor (HelperViewModel) -> AnyView, model: HelperViewModel) async throws -> [String] {
        // The app itself loads everything when it opens. Not awaited, because a silent computer never answers.
        let opening = Task { await model.refreshAll() }
        defer { opening.cancel() }
        let screen = try ScreenReader(page(model))
        defer { screen.close() }
        return try await screen.claims()
    }

    private func fullComputer() async -> StandInComputer {
        let computer = StandInComputer()
        for (_, call, full, _, _) in Self.things { await computer.answer(call, .data(full)) }
        await computer.answer("GET devices", .data("[\(StandInComputer.device("a", "Test iPhone"))]"))
        await computer.answer("GET jobs/job", .data(StandInComputer.job("job", "completed")))
        await computer.answer("GET jobs/job/logs", .data(#"[{"id":"x","jobId":"job","level":"info","message":"A line","at":"2026-07-20T12:00:00.000Z"}]"#))
        await computer.answer("GET trusted-sources", .data(#"[{"id":"r","name":"Another","url":"https://example.com/remote.json"}]"#))
        return computer
    }
}
