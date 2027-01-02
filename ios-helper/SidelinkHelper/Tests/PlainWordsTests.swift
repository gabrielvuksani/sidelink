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

    /// The computer knows why. An older one says nothing about it, and Apple's lock needs no words from there.
    func testAnAppleAccountSaysWhyItWaits() throws {
        func why(_ status: String, _ words: String?) throws -> String? {
            let reason = words.map { #","waitsBecause":"\#($0)""# } ?? ""
            return try decode(AccountDTO.self, #"{"id":"1","appleId":"a@example.com","teamId":"T","teamName":"Team","accountType":"free","status":"\#(status)"\#(reason)}"#).whyItWaits
        }
        XCTAssertEqual(try why("unauthenticated", "Apple wants a pause."), "Apple wants a pause.")
        XCTAssertNil(try why("active", ""))
        XCTAssertNil(try why("unauthenticated", nil))
        for words in ["Apple has locked this Apple Account.", nil] {
            XCTAssertTrue(try XCTUnwrap(why("locked", words)).contains("Then sign in on your computer"))
        }
    }

    /// A button that can only fail helps nobody. An older computer does not say what the account needs.
    func testAnAppleAccountIsSignedInToInTheWayThatCanWork() throws {
        func way(_ status: String, _ needs: String? = nil) throws -> AccountDTO.SignInWay {
            let said = needs.map { #","needs":"\#($0)""# } ?? ""
            return try decode(AccountDTO.self, #"{"id":"1","appleId":"a@example.com","teamId":"T","teamName":"Team","accountType":"free","status":"\#(status)"\#(said)}"#).signInWay
        }
        XCTAssertEqual(try way("session_expired", "password"), .form)
        XCTAssertEqual(try way("unauthenticated", "password"), .form)
        XCTAssertEqual(try way("session_expired"), .form)
        XCTAssertEqual(try way("locked", "unlock"), .onComputer)
        XCTAssertEqual(try way("locked"), .onComputer)
        // SideLink was cut off and does not know. Only on the computer can somebody say that the account is not locked.
        XCTAssertEqual(try way("unauthenticated", "unlock"), .onComputer)
        for (status, needs) in [("active", nil), ("unauthenticated", "sign-in"), ("requires_2fa", "code"), ("unauthenticated", nil)] as [(String, String?)] {
            XCTAssertEqual(try way(status, needs), .saved)
        }
    }

    /// "Password refused" only from a computer that means exactly that.
    func testAnAppleAccountBlamesThePasswordOnlyWhenAppleDid() throws {
        func text(_ status: String, _ needs: String) throws -> String {
            try decode(AccountDTO.self, #"{"id":"1","appleId":"a@example.com","teamId":"T","teamName":"Team","accountType":"free","status":"\#(status)","needs":"\#(needs)"}"#).statusText
        }
        XCTAssertEqual(try text("session_expired", "password"), "Password refused")
        XCTAssertEqual(try text("unauthenticated", "password"), "Not signed in")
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
