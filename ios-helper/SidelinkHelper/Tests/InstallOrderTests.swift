import XCTest
@testable import SidelinkHelper

/// A press takes the app file, the Apple Account, the device and the computer with it. That is what gets sent, or nothing.
@MainActor
final class InstallOrderTests: XCTestCase {
    private let computer = StandInComputer()
    private var model: HelperViewModel!
    private let app = #"{"name":"Made-Up App","bundleIdentifier":"com.example.app","downloadURL":"https://example.com/app.ipa"}"#

    override func setUp() async throws {
        await computer.answer("GET accounts", .data("[\(StandInComputer.account("one")),\(StandInComputer.account("two"))]"))
        await computer.answer("GET devices", .data("[\(StandInComputer.device("a", "Test iPhone")),\(StandInComputer.device("b", "Kitchen iPhone"))]"))
        await computer.answer("POST ipas/import-url", .data(StandInComputer.file("new")))
        await computer.answer("POST ipas/upload", .data(StandInComputer.file("new")))
        await computer.answer("POST install", .data(StandInComputer.job("job-1", "queued")))
        await computer.answer("GET jobs/job-1", .data(StandInComputer.job("job-1", "failed")))
        await computer.answer("GET jobs/job-2", .data(StandInComputer.job("job-2", "failed")))
        await computer.answer("GET jobs/job-1/logs", .data("[]"))
        await computer.answer("GET jobs/job-2/logs", .data("[]"))
        model = pairedModel(computer)
        await model.refreshAll()
        model.setPrimarySigningAccount("one", showConfirmation: false)
        model.selectedDeviceUdid = "a"
    }

    override func tearDown() async throws { model.clearPairing() }

    private func installFromASource() async throws {
        await model.installFromSource(try decoded(SourceAppDTO.self, app), sourceName: "Example")
    }

    // MARK: - The choice

    func testWhatWasChosenAtThePressIsSent() async throws {
        try await installFromASource()
        let sent = await computer.bodies("POST install")
        XCTAssertEqual(sent, [["ipaId": "new", "accountId": "one", "deviceUdid": "a"]])
        XCTAssertEqual(model.installConsoleResolvedSubtitle.contains("one@example.com, for Test iPhone"), true, model.installConsoleResolvedSubtitle)
    }

    func testNothingIsSentWhenTheChoiceChangesDuringTheDownload() async throws {
        let changes: [(String, @MainActor (HelperViewModel) -> Void)] = [
            ("another device", { $0.selectedDeviceUdid = "b" }),
            ("another account", { $0.setPrimarySigningAccount("two", showConfirmation: false) }),
            ("the device is gone", { model in model.devices.removeAll { $0.id == "a" } }),
            ("the account is gone", { model in model.accounts.removeAll { $0.id == "one" } }),
        ]
        for (what, change) in changes {
            try await setUp()
            await computer.hold("POST ipas/import-url")
            let before = await computer.count("POST ipas/import-url")
            let press = Task { try await installFromASource() }
            try await eventually("the download begins") { await computer.count("POST ipas/import-url") == before + 1 }
            change(model)
            await computer.release("POST ipas/import-url")
            try await press.value

            let sent = await computer.count("POST install")
            XCTAssertEqual(sent, 0, what)
            XCTAssertTrue(model.errorMessage?.contains("nothing was installed") == true, what)
            XCTAssertNotNil(model.retryUnavailableReason, "\(what): the same again would be refused again")
        }
    }

    func testARefreshThatBeganEarlierDoesNotUndoAChoice() async throws {
        await computer.hold("GET devices")
        let before = await computer.count("GET devices")
        let refresh = Task { await model.refreshAllSilently() }
        try await eventually("the refresh waits") { await computer.count("GET devices") == before + 1 }
        model.selectedDeviceUdid = "b"
        model.setPrimarySigningAccount("two", showConfirmation: false)
        await computer.release("GET devices")
        await refresh.value
        XCTAssertEqual(model.selectedDeviceUdid, "b")
        XCTAssertEqual(model.primarySigningAccountId, "two")
    }

    func testNothingTakesThePlaceOfADeviceOrAnAccountThatIsGone() async throws {
        await computer.answer("GET devices", .data("[\(StandInComputer.device("b", "Kitchen iPhone"))]"))
        await model.refreshAll()
        XCTAssertNil(model.selectedDevice)
        XCTAssertFalse(model.canStartInstall)
        XCTAssertTrue(model.installReadinessMessage?.contains("does not see the device") == true)

        await computer.answer("GET devices", .data("[\(StandInComputer.device("b", "Kitchen iPhone")),\(StandInComputer.device("a", "Test iPhone"))]"))
        await model.refreshAll()
        XCTAssertEqual(model.selectedDevice?.name, "Test iPhone", "It comes back by itself")

        await computer.answer("GET accounts", .data("[\(StandInComputer.account("two"))]"))
        await model.refreshAll()
        XCTAssertFalse(model.canStartInstall)
        XCTAssertNil(model.primarySigningSummary)
    }

    // MARK: - Files and links

    func testTheChosenFileIsAlwaysTheOneThatIsAddedAndNothingInstallsByItself() async throws {
        model.ipas = [try decoded(IpaArtifactDTO.self, StandInComputer.file("old", name: "App.ipa"))]
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appendingPathComponent("App.ipa")
        try Data("version 2".utf8).write(to: file)

        let uploaded = await model.importFile(at: file)
        XCTAssertEqual(uploaded?.id, "new")
        XCTAssertEqual(model.ipas.map(\.id), ["new", "old"])

        model.importURL = "https://elsewhere.example.com/app.ipa"
        model.linkImportIsOpen = true
        await model.importFromLink()?.value
        XCTAssertEqual(model.fileFromLink?.id, "new")
        XCTAssertEqual(model.importURL, "")

        let (uploads, downloads, installs) = await (computer.count("POST ipas/upload"), computer.count("POST ipas/import-url"), computer.count("POST install"))
        XCTAssertEqual([uploads, downloads, installs], [1, 1, 0])
        XCTAssertFalse(model.installConsolePresented)
    }

    /// Drawn and pressed: choosing a file ends on its page, which says where it would go.
    func testThePageOfTheFileSaysWhereItGoes() async throws {
        let ipa = try decoded(IpaArtifactDTO.self, StandInComputer.file("new"))
        let screen = try ScreenReader(AppDetailView(model: model, ipa: ipa))
        defer { screen.close() }
        try await screen.settle()
        XCTAssertTrue(screen.texts().contains { $0.contains("one@example.com") && $0.contains("Test iPhone") }, "\(screen.texts())")
        try screen.press("Install App")
        try await eventually("Install sends it") { await computer.count("POST install") == 1 }
    }

    // MARK: - Retry

    func testALostAnswerRepeatsTheSameRequest() async throws {
        await computer.answer("POST install", .lost, .data(StandInComputer.job("job-1", "queued")))
        try await installFromASource()
        XCTAssertNotNil(model.errorMessage)
        XCTAssertNil(model.retryUnavailableReason)
        await model.retryLastInstall()

        let keys = await computer.keys("POST install")
        XCTAssertEqual(keys.count, 2)
        XCTAssertEqual(Set(keys).count, 1)
        let downloads = await computer.count("POST ipas/import-url")
        XCTAssertEqual(downloads, 1, "The computer has the file already")
    }

    func testTheSamePressOnThePageAfterALostAnswerIsTheSameRequestToo() async throws {
        await computer.answer("POST install", .lost, .data(StandInComputer.job("job-1", "queued")))
        try await installFromASource()
        try await installFromASource()
        let keys = await computer.keys("POST install")
        XCTAssertEqual(keys.count, 2)
        XCTAssertEqual(Set(keys).count, 1)
    }

    func testAfterAKnownFailureEachPressIsANewRequest() async throws {
        await computer.answer("POST install", .data(StandInComputer.job("job-1", "queued")), .data(StandInComputer.job("job-2", "queued")), .data(StandInComputer.job("job-1", "queued")))
        try await installFromASource()
        XCTAssertEqual(model.presentedInstallJob?.status, "failed")

        // Two presses, one after the other, before the first has an answer.
        async let first: Void = model.retryLastInstall()
        async let second: Void = model.retryLastInstall()
        _ = await (first, second)
        var keys = await computer.keys("POST install")
        XCTAssertEqual(keys.count, 2)
        XCTAssertEqual(model.presentedInstallJob?.id, "job-2")

        await model.retryLastInstall()
        keys = await computer.keys("POST install")
        XCTAssertEqual(keys.count, 3)
        XCTAssertEqual(Set(keys).count, 3)
    }

    func testAnotherTaskIsNotAnsweredWithTheLastInstall() async throws {
        try await installFromASource()
        let renewal = try decoded(InstallJobDetailDTO.self, StandInComputer.job("renewal", "failed", operation: "refresh"))
        model.activeInstallJob = renewal
        model.installConsolePresentationJobId = renewal.id
        let before = await computer.count("POST install")
        await model.retryLastInstall()
        let after = await computer.count("POST install")
        XCTAssertEqual(after, before)
        XCTAssertEqual(model.errorMessage, "Start this again from the app itself, in Installed or Search.")
    }

    func testARepairThatFailedIsReviewedOnTheComputer() throws {
        let repair = try decoded(InstallJobDetailDTO.self, StandInComputer.job("repair", "failed", operation: "repair"))
        model.activeInstallJob = repair
        model.installConsolePresentationJobId = repair.id
        XCTAssertEqual(model.retryUnavailableReason, RenewalStop.review.instruction)
    }

    // MARK: - Results

    func testAReactivationInWhichNothingHappenedIsNoSuccess() async throws {
        let nothing = StandInComputer.job("job-1", "completed", operation: "reactivation", outcome: #""not_needed","outcomeReason":"too_early""#)
        await computer.answer("POST apps/app/reactivate", .data(nothing))
        await model.reactivateInstalledApp("app")
        XCTAssertEqual(model.toastMessage, "Too early, so nothing was done. The log says when to try again")

        let done = StandInComputer.job("job-1", "completed", operation: "reactivation", outcome: #""reactivated""#)
        await computer.answer("POST apps/app/reactivate", .data(done))
        await model.reactivateInstalledApp("app")
        XCTAssertEqual(model.toastMessage, "Reactivated")
    }

    func testResultsHaveTheSameWordsEverywhere() {
        func text(_ operation: InstallOperationKind, _ status: String?, _ outcome: String? = nil, _ reason: String? = nil) -> String {
            taskResultText(operation, status: status, outcome: outcome, reason: reason)
        }
        XCTAssertEqual(text(.refresh, "completed", "renewed"), "Renewed")
        XCTAssertEqual(text(.refresh, "completed", "not_needed", "too_early"), "Too early to renew, so nothing was done")
        XCTAssertEqual(text(.reactivation, "completed", "not_needed", "active"), "Nothing was done, because this app is active already")
        XCTAssertEqual(text(.reactivation, "completed"), "Reactivation done", "An older computer does not say what came of it")
        XCTAssertEqual(text(.reactivation, "failed"), "The reactivation failed")
        XCTAssertEqual(text(.refresh, nil), "Renewal queued")
    }
}
