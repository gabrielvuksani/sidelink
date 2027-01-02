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
}
