import SwiftUI
import XCTest
@testable import SidelinkHelper

/// What people should know although a step went well, such as a part of the app that was left out.
@MainActor
final class StepNoteTests: XCTestCase {
    private func job(_ validate: String, install: String = "running") throws -> InstallJobDetailDTO {
        try decoded(InstallJobDetailDTO.self, """
        {"id":"job","title":"Made-Up App","detail":"Now: Install","operation":"install","status":"running","currentStep":"install","revision":1,
         "createdAt":"2026-07-20T12:00:00.000Z","updatedAt":"2026-07-20T12:01:00.000Z","eligibleCommands":[],
         "steps":[{"name":"validate","status":"completed","startedAt":null,"completedAt":null,"error":null\(validate)},
                  {"name":"install","status":"\(install)","startedAt":null,"completedAt":null,"error":null,"note":"Another note"}]}
        """)
    }

    private func texts(_ job: InstallJobDetailDTO) async throws -> [String] {
        let screen = try ScreenReader(InstallProgressView(job: job, logs: [], twoFACode: .constant(""), onSubmitTwoFA: {}, isSubmitting: false))
        defer { screen.close() }
        try await screen.settle()
        return screen.texts()
    }

    func testTheNoteStandsUnderItsStep() async throws {
        let said = try await texts(job(#","note":"Without its watch app""#))
        let done = try XCTUnwrap(said.firstIndex(of: "Done"), "\(said)")
        XCTAssertEqual(said[done + 1], "Without its watch app", "\(said)")
    }

    func testAnOlderComputerSendsNoNote() async throws {
        let old = try job("")
        XCTAssertNil(old.steps.first?.note)
        let said = try await texts(old)
        XCTAssertTrue(said.contains("Done"), "\(said)")
    }

    /// The phone finds a failure in the log before the computer says so, and builds the step again.
    func testTheNoteStaysWhenThePhoneMarksTheStepAsFailed() throws {
        let line = try decoded(InstallJobLogDTO.self, #"{"id":"x","jobId":"job","level":"error","message":"It did not work","at":"2026-07-20T12:02:00.000Z"}"#)
        let model = unpairedModel(StandInComputer())
        let failed = try model.reconcileInstallJob(job(""), logs: [line])
        XCTAssertEqual(failed.steps.last?.status, "failed")
        XCTAssertEqual(failed.steps.last?.note, "Another note")
    }
}
