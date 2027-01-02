import SwiftUI
import XCTest
@testable import SidelinkHelper

/// One computer can look after several devices. What is on one of them never passes for what is on another.
@MainActor
final class SeveralDevicesTests: XCTestCase {
    private let computer = StandInComputer()
    private var model: HelperViewModel!

    override func setUp() async throws {
        await computer.answer("GET accounts", .data("[\(StandInComputer.account("one"))]"))
        await computer.answer("GET devices", .data("[\(StandInComputer.device("a", "Test iPhone")),\(StandInComputer.device("b", "Kitchen iPhone"))]"))
        await computer.answer("GET apps", .data("[\(StandInComputer.app("on-a", on: "a"))]"))
        await computer.answer("GET ipas", .data("[\(StandInComputer.file("file"))]"))
        model = pairedModel(computer)
        await model.refreshAll()
        model.selectedDeviceUdid = "b"
    }

    override func tearDown() async throws { model.clearPairing() }

    func testWhatIsOnTheOtherDeviceChangesNothingInTheList() async throws {
        let onB: [(String, StandInComputer.Answer)] = [
            ("nothing", .data(#"{"managed":[],"unmanaged":[]}"#)),
            ("one app", .data(#"{"managed":[\#(StandInComputer.app("on-b", on: "b"))],"unmanaged":[{"bundleId":"com.example.other","name":"Other"}]}"#)),
            ("not in sight", .refusal(404, "Your computer does not see this device now")),
        ]
        for (what, answer) in onB {
            await computer.answer("GET devices/b/all-apps", answer)
            await model.refreshAll()
            XCTAssertEqual(model.installedApps.map(\.id), ["on-a"], what)
        }
        XCTAssertEqual(model.unmanagedInstalledApps.map(\.bundleId), ["com.example.other"], "What was known stays")
        XCTAssertNotNil(model.loadState(.otherApps).problem)
        model.selectedDeviceUdid = "a"
        XCTAssertEqual(model.unmanagedInstalledApps.map(\.bundleId), [], "It was on the other device")
        XCTAssertEqual(model.loadState(.otherApps), .loading)
    }

    func testTheQuestionsNameTheDeviceOfTheApp() throws {
        let active = try decoded(InstalledAppDTO.self, StandInComputer.app("x", on: "a"))
        let gone = try decoded(InstalledAppDTO.self, StandInComputer.app("x", on: "a", status: "deactivated"))
        XCTAssertEqual(model.selectedDevice?.name, "Kitchen iPhone")
        XCTAssertTrue(active.deactivationQuestion(on: model.deviceName(active.deviceUdid)).hasPrefix("Take Made-Up App off Test iPhone?"))
        XCTAssertTrue(active.stopTrackingQuestion(on: model.deviceName(active.deviceUdid)).contains("on Test iPhone?"))
        let forGone = gone.stopTrackingQuestion(on: model.deviceName(gone.deviceUdid))
        XCTAssertTrue(forGone.contains("for Test iPhone?") && forGone.contains("not there now"), forGone)
        XCTAssertEqual(model.deviceName("away"), "a device your computer does not see now")
    }

    /// Pressed on the real page, with the other device chosen.
    func testDeactivateAsksAboutTheDeviceItHappensOn() async throws {
        let screen = try ScreenReader(InstalledTab(model: model))
        defer { screen.close() }
        try await screen.settle(1)
        XCTAssertTrue(screen.texts().contains("Test iPhone"), "The card says where the app is. \(screen.texts())")
        try screen.press("Deactivate")
        var question: String?
        for _ in 0 ..< 20 where question == nil {
            try await screen.settle(0.5)
            question = screen.texts().first { $0.contains("are deleted there") }
        }
        XCTAssertEqual(question?.hasPrefix("Take Made-Up App off Test iPhone?"), true, "\(screen.texts())")
    }

    /// The word stands beside a file only when the app is on the device for new installs now.
    func testAFileIsInstalledOnlyWhereItsAppIs() async throws {
        func badges(_ app: String) async throws -> Int {
            model.installedApps = [try decoded(InstalledAppDTO.self, app)]
            model.ipas = [try decoded(IpaArtifactDTO.self, StandInComputer.file("file"))]
            await computer.answer("GET apps", .data("[\(app)]"))
            let screen = try ScreenReader(InstalledTab(model: model))
            defer { screen.close() }
            try await screen.settle(1)
            return screen.texts().filter { $0.components(separatedBy: ", ").contains("Installed") }.count
        }
        let here = try await badges(StandInComputer.app("x", on: "b"))
        let deactivated = try await badges(StandInComputer.app("x", on: "b", status: "deactivated"))
        let elsewhere = try await badges(StandInComputer.app("x", on: "a"))
        XCTAssertEqual(deactivated, here - 1)
        XCTAssertEqual(elsewhere, here - 1)
    }

    // MARK: - A stopped app

    private func cardTexts(_ app: String, state: String? = nil) async throws -> [String] {
        let install = try decoded(InstalledAppDTO.self, app)
        model.installedApps = [install]
        model.autoRefreshStates = try state.map { [try decoded(AutoRefreshStateDTO.self, $0)] } ?? []
        let screen = try ScreenReader(ScrollView { InstalledTab(model: self.model).installedAppCard(install) })
        defer { screen.close() }
        try await screen.settle()
        return screen.texts()
    }

    private func state(waitsFor: String, isRunning: Bool = false) -> String {
        """
        {"installedAppId":"x","bundleId":"com.example.app","appName":"Made-Up App","deviceUdid":"a","expiresAt":"2099-01-01T00:00:00.000Z",
         "isExpired":false,"needsRefresh":true,"msUntilExpiry":1,"refreshInProgress":\(isRunning),"waitsFor":"\(waitsFor)"}
        """
    }

    func testTheMainButtonOfAStoppedAppLeadsToWhatHelps() async throws {
        let app = StandInComputer.app("x", on: "a")
        let fine = try await cardTexts(app)
        XCTAssertTrue(fine.contains("Renew"), "\(fine)")

        let signIn = try await cardTexts(app, state: state(waitsFor: "sign-in"))
        XCTAssertTrue(signIn.contains("Sign In Again"), "\(signIn)")
        XCTAssertFalse(signIn.contains("Renew"))

        for (what, card) in [
            ("review", try await cardTexts(StandInComputer.app("x", on: "a", extra: #","renewalRepairRequired":true"#))),
            ("missing file", try await cardTexts(StandInComputer.app("x", on: "a", extra: #","renewalRepairRequired":true,"sourceFileMissing":true"#))),
            ("certificate", try await cardTexts(app, state: state(waitsFor: "certificate"))),
        ] {
            XCTAssertFalse(card.contains("Renew") || card.contains("Sign In Again"), "\(what): \(card)")
            XCTAssertEqual(card.filter { $0.contains("On your computer, open SideLink") }.count, 1, "\(what): said once. \(card)")
        }

        let atWork = try await cardTexts(app, state: state(waitsFor: "certificate", isRunning: true))
        XCTAssertTrue(atWork.contains("Renew"), "\(atWork)")
    }

    func testAnAppThatCanOnlyBeInstalledAgainHasNoRenewAndSaysWhy() async throws {
        let why = "SideLink cannot renew it. Install it again."
        let again = #","mustInstallAgain":"a-new-reason","installAgainText":"\#(why)""#
        for (what, app, state) in [
            ("not due", StandInComputer.app("x", on: "a", extra: again), nil),
            ("due", StandInComputer.app("x", on: "a", extra: again), state(waitsFor: "sign-in")),
            ("at work", StandInComputer.app("x", on: "a", extra: again), state(waitsFor: "certificate", isRunning: true)),
            ("deactivated", StandInComputer.app("x", on: "a", status: "deactivated", extra: again), nil),
        ] {
            let card = try await cardTexts(app, state: state)
            for button in ["Renew", "Reactivate", "Sign In Again"] { XCTAssertFalse(card.contains(button), "\(what): \(button) in \(card)") }
            XCTAssertEqual(card.filter { $0.contains(why) }.count, 1, "\(what): said once. \(card)")
        }

        model.installedApps = [try decoded(InstalledAppDTO.self, StandInComputer.app("x", on: "a", extra: again))]
        await model.triggerRefresh(installId: "x")
        XCTAssertEqual(model.errorMessage, why)
        await model.reactivateInstalledApp("x")
        XCTAssertEqual(model.errorMessage, why)
        let asked = await computer.requests.filter { $0.call.hasPrefix("POST") }.count
        XCTAssertEqual(asked, 0)
    }

    func testAStoppedAppIsNotAskedFor() async throws {
        model.installedApps = [try decoded(InstalledAppDTO.self, StandInComputer.app("x", on: "a"))]
        model.autoRefreshStates = [try decoded(AutoRefreshStateDTO.self, state(waitsFor: "sign-in"))]
        // It looks once more before it sends anybody to a sign-in, and the computer still says so.
        await computer.answer("GET auto-refresh-states", .data("[\(state(waitsFor: "sign-in"))]"))
        await model.triggerRefresh(installId: "x")
        XCTAssertEqual(model.errorMessage, RenewalStop.signIn.instruction)
        let asked = await computer.count("POST refresh")
        XCTAssertEqual(asked, 0)
    }
}
