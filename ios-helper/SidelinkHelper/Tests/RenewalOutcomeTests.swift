import XCTest
@testable import SidelinkHelper

final class RenewalOutcomeTests: XCTestCase {
    func testRefreshReceiptPreservesNoOpReason() throws {
        let data = Data(#"{"id":"job","operation":"refresh","status":"completed","outcome":"not_needed","outcomeReason":"deactivated"}"#.utf8)
        let job = try JSONDecoder().decode(InstallJobDTO.self, from: data)
        XCTAssertEqual(job.outcome, "not_needed")
        XCTAssertEqual(job.outcomeReason, "deactivated")
    }

    /// The computer tried nothing, so the phone calls it no failure and no renewal.
    func testARenewalThatCameTooEarlyIsNoFailure() throws {
        let data = Data(#"{"id":"job","title":"Renew App","detail":"Too early to renew, so nothing was done","operation":"refresh","status":"completed","steps":[],"revision":2,"createdAt":"2026-09-22T12:00:00Z","updatedAt":"2026-09-22T12:01:00Z","eligibleCommands":[],"outcome":"not_needed","outcomeReason":"too_early"}"#.utf8)
        let job = try JSONDecoder().decode(InstallJobDetailDTO.self, from: data)
        XCTAssertEqual(job.statusText, "Too early")
        XCTAssertEqual(nothingDoneText(job.outcomeReason), job.detail)
        XCTAssertEqual(nothingDoneText("not_due"), "Not due yet, so nothing was done")
        XCTAssertEqual(nothingDoneText("on_strike"), "Nothing was done")
    }

    /// Green would say that the app lasts longer now.
    func testARenewalInWhichNothingWasDoneIsNotGreen() {
        XCTAssertEqual(installStatusTone("completed", outcome: "not_needed"), .neutral)
        for outcome in ["installed", "renewed", "reactivated", nil] {
            XCTAssertEqual(installStatusTone("completed", outcome: outcome), .success, outcome ?? "an older computer")
        }
        XCTAssertEqual(installStatusTone("failed", outcome: nil), .danger)
        XCTAssertEqual(installStatusTone("waiting_2fa", outcome: nil), .warning)
        XCTAssertEqual(installStatusTone("running", outcome: nil), .accent)
        XCTAssertEqual(installStatusTone("on_strike", outcome: nil), .warning)
    }

    func testLegacyReceiptStillDecodes() throws {
        let data = Data(#"{"id":"job","status":"completed"}"#.utf8)
        let job = try JSONDecoder().decode(InstallJobDTO.self, from: data)
        XCTAssertNil(job.outcome)
    }

    func testDetailedRepairReceiptKeepsItsOperationAndOutcome() throws {
        let data = Data(#"{"id":"job","title":"App","detail":"Repair","operation":"repair","status":"completed","steps":[],"revision":2,"createdAt":"2026-09-22T12:00:00Z","updatedAt":"2026-09-22T12:01:00Z","eligibleCommands":[],"outcome":"renewed"}"#.utf8)
        let job = try JSONDecoder().decode(InstallJobDetailDTO.self, from: data)
        XCTAssertEqual(job.operationKind, .repair)
        XCTAssertEqual(job.outcome, "renewed")
    }

    /// Renew All says how many apps wait for their device, in the words of the page. An older computer counts them with
    /// the others, and then the app says what it said before.
    @MainActor
    func testRenewAllSaysWhatWaitsForItsDevice() async throws {
        let computer = StandInComputer()
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await model.refreshAllSilently()
        for (answer, words) in [
            (#""needsReview":0,"waitsForDevice":1,"skipped":1"#, "2 renewals queued on your computer; 1 app was left out until its device has said what it has"),
            (#""needsReview":1,"waitsForDevice":2,"skipped":3"#, "2 renewals queued on your computer; 1 needs you first; 2 apps were left out until their devices have said what they have"),
            (#""needsReview":1,"waitsForDevice":0,"skipped":1"#, "2 renewals queued on your computer; 1 needs you first"),
            (#""needsReview":1,"skipped":1"#, "2 renewals queued on your computer; 1 needs you first"),
            (#""skipped":3"#, "2 renewals queued on your computer; 3 skipped"),
        ] {
            await computer.answer("POST refresh-all", .data(#"{"triggered":2,"alreadyRunning":0,\#(answer),"errors":[]}"#))
            await model.refreshAllApps()
            XCTAssertEqual(model.toastMessage, words)
        }
    }
}
