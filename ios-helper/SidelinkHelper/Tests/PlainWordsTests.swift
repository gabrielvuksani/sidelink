import XCTest
@testable import SidelinkHelper

/// What the computer sends as a short name is shown in words, the same words as on the computer.
final class PlainWordsTests: XCTestCase {
    func testStepsAndHowTheyStand() {
        XCTAssertEqual(
            ["validate", "authenticate", "provision", "sign", "install", "register"].map(installStepLabel),
            ["Check the app", "Sign in", "Set up at Apple", "Sign the app", "Install", "Confirm"]
        )
        XCTAssertEqual(
            ["pending", "running", "completed", "failed", "skipped"].map { installStepStateLabel($0) },
            ["Not yet", "Now", "Done", "Failed", "Skipped"]
        )
        XCTAssertEqual(installStepStateLabel("running", jobStatus: "waiting_2fa"), "Needs a code")
        XCTAssertEqual(
            ["queued", "running", "waiting_2fa", "completed", "failed"].map { installStatusLabel($0, outcome: nil) },
            ["Queued", "In progress", "Needs a code", "Completed", "Failed"]
        )
        XCTAssertEqual(installStatusLabel("completed", outcome: "not_needed"), "No renewal needed")
        XCTAssertEqual(installStatusLabel("completed", outcome: "not_needed", reason: "too_early"), "Too early")
        XCTAssertEqual(installStatusLabel("completed", outcome: "not_needed", reason: "active"), "Already active")
    }

    func testANewerComputersOwnNamesAreNotShown() {
        XCTAssertEqual(installStepLabel("notarize_app"), "Another step")
        XCTAssertEqual(installStepStateLabel("half_done"), "Unknown")
        XCTAssertEqual(installStatusLabel("on_hold", outcome: nil), "Unknown")
    }

    func testAnAppleAccountSaysNothingAboutAnUnknownType() throws {
        XCTAssertEqual(try account(type: "free").teamText, "Personal Team · Free")
        XCTAssertEqual(try account(type: "paid").teamText, "Personal Team · Paid")
        XCTAssertEqual(try account(type: "unknown").teamText, "Personal Team")
        XCTAssertEqual(
            try ["active", "requires_2fa", "session_expired", "locked", "unauthenticated"].map { try account(status: $0).statusText },
            ["Signed in", "Needs a code", "Sign in again", "Locked", "Not signed in"]
        )
    }

    func testLogLevelsAndCategories() throws {
        let levels = try ["info", "warn", "error", "debug"].map {
            try decode(HelperLogEntryDTO.self, #"{"id":"1","level":"\#($0)","code":"A","message":"","at":""}"#).levelText
        }
        XCTAssertEqual(levels, ["Info", "Warning", "Error", "Detail"])
        XCTAssertEqual(try app(category: "photo-video").categoryText, "Photo & Video")
        XCTAssertEqual(try app(category: "Emulators").categoryText, "Emulators")
        XCTAssertNil(try app(category: "").categoryText)
    }

    func testCertificatesEndInTheWordsOfTheComputer() {
        XCTAssertEqual([HelperCertificateDTO.Health.valid, .expiring, .notSeen, .expired, .revoked].map(\.text), ["Valid", "Ends soon", "Not seen at Apple", "Expired", "Ended early"])
    }

    private func account(type: String = "free", status: String = "active") throws -> AccountDTO {
        try decode(AccountDTO.self, #"{"id":"a","appleId":"owner@example.com","teamId":"T","teamName":"Personal Team","accountType":"\#(type)","status":"\#(status)"}"#)
    }

    private func app(category: String) throws -> SourceAppDTO {
        try decode(SourceAppDTO.self, #"{"name":"A","bundleIdentifier":"com.example.a","category":"\#(category)"}"#)
    }

    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }
}
