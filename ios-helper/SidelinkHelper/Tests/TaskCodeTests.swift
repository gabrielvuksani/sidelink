import SwiftUI
import XCTest
@testable import SidelinkHelper

/// A task that waits for a code from Apple, in the window that shows it.
@MainActor
final class TaskCodeTests: XCTestCase {
    private let computer = StandInComputer()
    private var model: HelperViewModel!

    override func setUp() async throws { model = pairedModel(computer) }
    override func tearDown() async throws { model.clearPairing() }

    private func computerHas(_ status: String, _ code: (id: String, sent: Int)?, revision: Int = 1) async {
        let codeRequest = code.map { #","codeRequest":{"id":"\#($0.id)","codesSent":\#($0.sent)}"# } ?? ""
        let job = """
        {"id":"renewal","title":"Renew Made-Up App","detail":"Look at your other devices.","operation":"refresh","status":"\(status)","currentStep":"authenticate","steps":[],"revision":\(revision),
         "createdAt":"2026-07-20T12:00:00.000Z","updatedAt":"2026-07-20T12:01:00.000Z","eligibleCommands":["cancel","submit_2fa"]\(codeRequest)}
        """
        await computer.answer("GET jobs", .data("[\(job)]"))
        await computer.answer("GET jobs/renewal", .data(job))
    }

    /// Somebody asks for another code on the computer while this window is open.
    func testWhatIsTypedIsOnlyForTheCodeThatWasThere() async throws {
        let (new, other) = ("Apple sent a new code.", "Apple sent another code. Enter that one.")
        let looks: [(now: String, status: String, code: (id: String, sent: Int)?, isLeft: Bool, news: String?)] = [
            ("nothing has changed", "waiting_2fa", ("first", 1), true, nil),
            ("Apple sent a new one for the same sign-in", "waiting_2fa", ("first", 2), false, new),
            ("nothing has changed since", "waiting_2fa", ("first", 2), true, new),
            ("Apple asked for another one", "waiting_2fa", ("second", 1), false, other),
            ("Apple wants a pause", "waiting_2fa", nil, true, other),
            ("the pause is over", "waiting_2fa", ("second", 1), true, other),
            ("somebody has signed in with it", "running", nil, false, nil),
        ]
        await computerHas("waiting_2fa", ("first", 1))
        await model.openDailyOperation(jobId: "renewal")
        for (now, status, code, isLeft, news) in looks {
            model.activeInstall2FACode = "123"
            await computerHas(status, code)
            await model.refreshAllSilently()
            XCTAssertEqual(model.activeInstall2FACode, isLeft ? "123" : "", now)
            XCTAssertEqual(model.installCodeNews, news, now)
        }
    }

    /// It looks by itself, and a new code changes nothing else about the task.
    func testTheOpenWindowHearsOfANewCodeByItself() async throws {
        await computerHas("waiting_2fa", ("first", 1))
        await model.openDailyOperation(jobId: "renewal")
        model.activeInstall2FACode = "123"
        let lists = await computer.count("GET jobs")
        await computerHas("waiting_2fa", ("first", 2))
        for _ in 0 ..< 40 where !model.activeInstall2FACode.isEmpty { try await Task.sleep(nanoseconds: 100_000_000) }
        XCTAssertEqual(model.activeInstall2FACode, "")
        XCTAssertEqual(model.installCodeNews, "Apple sent a new code.")
        let after = await computer.count("GET jobs")
        XCTAssertEqual(after, lists, "only the task itself was read")
    }

    /// It names no code. So the digits stay as long as the task waits, and no longer.
    func testAnOlderComputerTakesNothingAwayWhileTheTaskWaits() async throws {
        await computerHas("waiting_2fa", nil)
        await model.openDailyOperation(jobId: "renewal")
        model.activeInstall2FACode = "123"
        await model.refreshAllSilently()
        XCTAssertEqual(model.activeInstall2FACode, "123")
        XCTAssertNil(model.installCodeNews)
        await computerHas("failed", nil, revision: 2)
        await model.refreshAllSilently()
        XCTAssertEqual(model.activeInstall2FACode, "")
    }

    /// Another one can be open by the time it arrives, and then the computer sends nothing to Apple.
    func testTheCodeSaysForWhichRequestItWasTyped() async throws {
        for (number, code) in [("first", 1), ("second", 1), nil].enumerated() as EnumeratedSequence<[(id: String, sent: Int)?]> {
            let model = pairedModel(computer)
            defer { model.clearPairing() }
            await computerHas("waiting_2fa", code)
            await model.refreshAllSilently()
            await computer.answer("POST jobs/renewal/commands/2fa", .data("null"))
            model.activeInstall2FACode = "123456"
            await model.submitActiveInstall2FA(renderedJob: try XCTUnwrap(model.presentedInstallJob))
            let sent = await computer.bodies("POST jobs/renewal/commands/2fa")
            XCTAssertEqual(sent.count, number + 1)
            XCTAssertEqual([sent.last?["code"], sent.last?["requestId"]], ["123456", code?.id])
        }
    }

    /// The first code got no answer, so it is not sent again. Another one is another matter.
    func testANewCodeCanBeSentAlthoughNobodyKnowsAboutTheOneBefore() async throws {
        await computerHas("waiting_2fa", ("first", 1))
        await model.refreshAllSilently()
        await computer.answer("POST jobs/renewal/commands/2fa", .lost, .data("null"))
        model.activeInstall2FACode = "111111"
        await model.submitActiveInstall2FA(renderedJob: try XCTUnwrap(model.presentedInstallJob))
        await model.refreshAllSilently()
        XCTAssertNotNil(model.presentedActivityCommandDisabledReason)

        await computerHas("waiting_2fa", ("first", 2))
        await model.refreshAllSilently()
        XCTAssertNil(model.presentedActivityCommandDisabledReason)
        let screen = try ScreenReader(InstallConsoleSheet(model: model))
        defer { screen.close() }
        model.activeInstall2FACode = "222222"
        try await screen.settle()
        XCTAssertTrue(screen.texts().contains("Apple sent a new code."), "\(screen.texts())")
        try screen.press("Submit Code")
        try await eventually("the new one is sent") { await computer.count("POST jobs/renewal/commands/2fa") == 2 }
    }

    /// Nobody is at the computer. A notification only opens the app, and then the app looks.
    func testARenewalIsFoundFromEverywhereAndTakesItsCodeHere() async throws {
        let today = CaptureFixture.todaySnapshot(now: Date(), headline: "Apple wants a code", summary: "x", actions: [
            CaptureFixture.action(id: "waiting-2fa", title: "Apple wants a code", detail: "SideLink cannot go on until you enter it.", action: "Enter the code", tone: "critical", target: CaptureFixture.target("job", jobId: "renewal")),
        ], recentOutcomes: [])
        await computer.answer("GET today", .data(String(decoding: try JSONSerialization.data(withJSONObject: today), as: UTF8.self)))
        let ways: [(from: String, page: (HelperViewModel) -> AnyView?, row: String)] = [
            ("a notification", { _ in nil }, ""),
            ("Today", { AnyView(TodayTab(model: $0, onNavigate: { _ in })) }, "Apple wants a code"),
            ("Activity", { model in AnyView(NavigationStack { ActivityView(model: model) }) }, "Renew Made-Up App"),
        ]
        for (number, way) in ways.enumerated() {
            await computerHas("waiting_2fa", ("first", 1))
            let model = pairedModel(computer)
            defer { model.clearPairing() }
            await model.refreshAllSilently()
            XCTAssertTrue(model.installConsolePresented, way.from)
            if let page = way.page(model) {
                model.requestInstallConsoleClose()
                await model.refreshAllSilently()
                XCTAssertFalse(model.installConsolePresented, way.from)
                let screen = try ScreenReader(page)
                defer { screen.close() }
                try await screen.settle()
                try screen.press(rowWith: way.row)
                try await eventually("it opens from \(way.from)") { model.installConsolePresented && model.presentedActivityCommandDisabledReason == nil }
            }

            let window = try ScreenReader(InstallConsoleSheet(model: model))
            defer { window.close() }
            model.activeInstall2FACode = "123456"
            try await window.settle()
            XCTAssertTrue(window.texts().contains("Code from Apple"), "\(way.from): \(window.texts())")
            await computer.answer("POST jobs/renewal/commands/2fa", .data("null"))
            try window.press("Submit Code")
            try await eventually("the code is sent from \(way.from)") { await computer.count("POST jobs/renewal/commands/2fa") == number + 1 }
            await computerHas("completed", nil, revision: 2)
            try await eventually("it goes on from \(way.from)") { model.presentedInstallJob?.status == "completed" }
        }
    }
}
