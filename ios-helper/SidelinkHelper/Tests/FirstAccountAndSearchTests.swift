import XCTest
@testable import SidelinkHelper

@MainActor
final class FirstAccountAndSearchTests: XCTestCase {
    private let computer = StandInComputer()

    /// The sign-in worked. That the list comes later, or not at all, is another matter.
    func testTheFirstAccountLeavesNoErrorBehind() async throws {
        let signsIn: [(String, @MainActor (HelperViewModel) async -> Void)] = [
            ("without a code", { await $0.signInAppleAccount(appleId: "one@example.com", password: "secret") }),
            ("with a code", { model in
                model.pendingAppleAuth = PendingAppleAuthContext(mode: .signIn, appleId: "one@example.com", password: "secret", accountId: nil)
                model.pendingAppleAuthIdentity = model.currentPairingIdentity()
                await model.submitPendingAppleAccount2FA(code: "123456")
            }),
        ]
        for (how, signIn) in signsIn {
            await computer.answer("POST apple/signin", .data(StandInComputer.account("one")))
            await computer.answer("POST apple/2fa", .data(StandInComputer.account("one")))
            await computer.answer("GET accounts", .refusal(400, "Not now."))
            let model = pairedModel(computer)
            defer { model.clearPairing() }
            await signIn(model)
            XCTAssertNil(model.errorMessage, how)
            XCTAssertNil(model.pendingAppleAuth, how)
            XCTAssertEqual(model.toastMessage, "Apple Account added. New installs use it", how)
            XCTAssertEqual(model.primaryActiveSigningAccount?.id, "one", how)
            XCTAssertNotNil(model.loadState(.accounts).problem, how)
        }
    }

    func testAnotherAccountDoesNotTakeThePlaceOfTheChosenOne() async throws {
        await computer.answer("GET accounts", .data("[\(StandInComputer.account("one"))]"))
        await computer.answer("POST apple/signin", .data(StandInComputer.account("two")))
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await model.refreshAll()
        await model.signInAppleAccount(appleId: "two@example.com", password: "secret")
        XCTAssertEqual(model.toastMessage, "Apple Account added. New installs still use one@example.com")
        XCTAssertEqual(model.primarySigningAccountId, "one")
    }

    func testSigningInAgainSaysOnlyThat() async throws {
        await computer.answer("GET accounts", .data("[\(StandInComputer.account("one", status: "session_expired"))]"))
        await computer.answer("POST apple/accounts/one/reauth", .data(StandInComputer.account("one")))
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await model.refreshAll()
        model.primarySigningAccountId = "one"
        await computer.hold("GET accounts")
        let press = Task { await model.reauthenticateAppleAccount(accountId: "one") }
        try await eventually("it is signed in before the list comes") { model.primaryActiveSigningAccount != nil }
        XCTAssertEqual(model.toastMessage, "Signed in to Apple")
        await computer.release("GET accounts")
        await press.value
    }

    // MARK: - Search

    private func model(_ versions: [(source: String, version: String)], link: String = "https://example.com/app.ipa") throws -> HelperViewModel {
        let model = pairedModel(computer)
        model.sourceCatalogs = try versions.map { entry in
            let manifest = try decoded(SourceManifestDTO.self, #"{"name":"\#(entry.source)","apps":[\#(StandInComputer.sourceApp(version: entry.version, link: link))]}"#)
            return SourceCatalog(sourceId: entry.source, sourceURL: "https://example.com/\(entry.source)", manifest: manifest, isBuiltIn: false)
        }
        return model
    }

    func testSearchOffersEachAppOnceInItsNewestVersion() throws {
        for (versions, source) in [
            ([("Old", "1.9"), ("New", "1.10")], "New"),
            ([("New", "1.10"), ("Old", "1.9")], "New"),
            ([("First", "2.0"), ("Same", "2.0")], "First"),
            ([("Early", "2.0-beta"), ("Done", "2.1")], "Done"),
            ([("Unknown", ""), ("Known", "0.1")], "Known"),
        ] as [([(String, String)], String)] {
            let model = try model(versions.map { (source: $0.0, version: $0.1) })
            defer { model.clearPairing() }
            XCTAssertEqual(model.newestSourceApps.map(\.sourceName), [source], "\(versions)")
            XCTAssertEqual(Set(model.newestSourceApps.map(\.id)).count, model.newestSourceApps.count)
        }
    }
}
