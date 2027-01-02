import SwiftUI
import XCTest
@testable import SidelinkHelper

/// Sources that do not load, what somebody typed meanwhile, and what goes with an Apple Account.
@MainActor
final class SourcesAndAccountsTests: XCTestCase {
    private let computer = StandInComputer()
    private var model: HelperViewModel!

    override func setUp() async throws {
        UserDefaults.standard.removeObject(forKey: "customSourceURLs")
        model = pairedModel(computer)
    }

    override func tearDown() async throws {
        model.clearPairing()
        UserDefaults.standard.removeObject(forKey: "customSourceURLs")
    }

    private func texts(_ screen: some View) async throws -> [String] {
        let reader = try ScreenReader(screen)
        defer { reader.close() }
        try await reader.settle()
        return reader.texts(withButtons: true)
    }

    // MARK: - Sources that do not load

    private func deadSource(isBuiltIn: Bool = false) -> String {
        #"{"id":"dead","name":"Old Source","url":"https://example.com/dead.json","enabled":true,"isBuiltIn":\#(isBuiltIn),"appCount":0,"createdAt":"","cachedManifest":null}"#
    }

    func testASourceWithoutItsAppsCanBeTriedAgainAndRemoved() async throws {
        await computer.answer("GET sources", .data("[\(deadSource())]"))
        await computer.answer("POST sources/dead/refresh", .data(deadSource()))
        await computer.answer("DELETE sources/dead", .data("null"))
        await model.refreshAll()
        let dead = try XCTUnwrap(model.sourceCatalogFailures.first)

        let said = try await texts(SourcesTab(model: model))
        XCTAssertTrue(said.contains { $0.contains("Old Source") && $0.replacingOccurrences(of: "\u{200B}", with: "").contains("https://example.com/dead.json") }, "\(said)")
        XCTAssertTrue(said.contains("Try Again") && said.contains("Remove"), "\(said)")
        XCTAssertFalse(said.contains { $0.contains("No Sources of Your Own") }, "\(said)")
        XCTAssertTrue(model.hasSourceURL("https://example.com/dead.json"))

        await model.tryAgain(dead)
        let asked = await computer.count("POST sources/dead/refresh")
        XCTAssertEqual(asked, 1, "Only the computer can read it again")

        await computer.answer("GET sources", .data("[]"))
        await model.removeCustomSource(dead.url)
        let removed = await computer.count("DELETE sources/dead")
        XCTAssertEqual(removed, 1)
        XCTAssertTrue(model.sourceCatalogFailures.isEmpty)
    }

    func testTheSourceOfSideLinkStays() async throws {
        await computer.answer("GET sources", .data("[\(deadSource(isBuiltIn: true))]"))
        await model.refreshSourceCatalogs()
        let source = try XCTUnwrap(model.sourceCatalogFailures.first)
        XCTAssertFalse(model.canRemove(source))
        await model.removeCustomSource(source.url)
        let removed = await computer.count("DELETE sources/dead")
        XCTAssertEqual(removed, 0)
    }

    /// Saved long ago without a pairing. Now the address is dead and the app was opened again.
    func testADeadSourceCanBeRemovedWithoutAPairingToo() async throws {
        UserDefaults.standard.set(#"["https://example.com/dead.json"]"#, forKey: "customSourceURLs")
        let reopened = unpairedModel(computer)
        await reopened.refreshSourceCatalogs()
        let dead = try XCTUnwrap(reopened.sourceCatalogFailures.first { $0.url == "https://example.com/dead.json" })
        XCTAssertTrue(reopened.canRemove(dead))
        let official = try XCTUnwrap(reopened.sourceCatalogFailures.first { $0.isBuiltIn })
        XCTAssertFalse(reopened.canRemove(official))

        await reopened.removeCustomSource(dead.url)
        XCTAssertFalse(reopened.sourceCatalogFailures.contains { $0.url == dead.url })
        XCTAssertFalse(UserDefaults.standard.string(forKey: "customSourceURLs")?.contains("dead") ?? true)
    }

    // MARK: - What somebody types meanwhile

    func testTheNextLinkStaysWhenAnImportEnds() async throws {
        await computer.answer("POST ipas/import-url", .data(StandInComputer.file("a")))
        await computer.hold("POST ipas/import-url")
        model.importURL = "https://example.com/a.ipa"
        let first = Task { await model.importFromURL() }
        try await eventually("A is on its way") { await computer.count("POST ipas/import-url") == 1 }
        model.importURL = "https://example.com/b.ipa"
        await computer.release("POST ipas/import-url")
        let imported = await first.value
        XCTAssertEqual(imported?.id, "a")
        XCTAssertEqual(model.importURL, "https://example.com/b.ipa")
    }

    /// Pressed on the sheet: it stays open for the next link and says where the first one went.
    func testTheSheetStaysForTheNextLink() async throws {
        await computer.answer("POST ipas/import-url", .data(StandInComputer.file("a")))
        await computer.hold("POST ipas/import-url")
        model.importURL = "https://example.com/a.ipa"
        var opened: [String] = []
        let screen = try ScreenReader(InstalledImportURLSheet(model: model) { opened.append($0.id) })
        defer { screen.close() }
        try await screen.settle()
        try screen.press("Import App File")
        try await eventually("A is on its way") { await computer.count("POST ipas/import-url") == 1 }
        model.importURL = "https://example.com/b.ipa"
        await computer.release("POST ipas/import-url")
        try await eventually("the sheet says where A is") { screen.texts().contains { $0.contains("Made-Up App is in Library now.") } }
        XCTAssertEqual(opened, [])
        XCTAssertEqual(model.importURL, "https://example.com/b.ipa")
    }

    func testTheNextAddressStaysWhenASourceIsAdded() async throws {
        await computer.answer("POST sources", .data("{}"))
        await computer.hold("POST sources")
        model.sourceURLInput = "https://example.com/a.json"
        let first = Task { await model.addCustomSource() }
        try await eventually("A is on its way") { await computer.count("POST sources") == 1 }
        model.sourceURLInput = "https://example.com/b.json"
        await computer.release("POST sources")
        let isAdded = await first.value
        XCTAssertTrue(isAdded)
        XCTAssertEqual(model.sourceURLInput, "https://example.com/b.json")
    }

    func testAProblemOfSomethingElseDoesNotMakeItAFailure() async throws {
        await computer.answer("POST sources", .data("{}"))
        await computer.hold("POST sources")
        model.sourceURLInput = "https://example.com/a.json"
        let first = Task { await model.addCustomSource() }
        try await eventually("A is on its way") { await computer.count("POST sources") == 1 }
        model.errorMessage = "Something else"
        await computer.release("POST sources")
        let isAdded = await first.value
        XCTAssertTrue(isAdded)
        XCTAssertEqual(model.sourceURLInput, "")
    }

    func testATrustedSourceLeavesTheFieldAlone() async throws {
        await computer.answer("POST sources", .data("{}"))
        model.sourceURLInput = "https://example.com/draft.json"
        await model.addTrustedSource(HelperViewModel.bundledTrustedSources[0])
        XCTAssertEqual(model.sourceURLInput, "https://example.com/draft.json")
        let sent = await computer.bodies("POST sources")
        XCTAssertEqual(sent, [["url": HelperViewModel.bundledTrustedSources[0].url]])
    }

    func testASourceFromALinkClosesOnlyItsOwnQuestion() async throws {
        await computer.answer("POST sources", .data("{}"))
        await computer.hold("POST sources")
        let first = AskedSource(url: "https://example.com/a.json")
        model.askedSource = first
        let adding = Task { await model.addAskedSource(first) }
        try await eventually("A is on its way") { await computer.count("POST sources") == 1 }
        // A second press, and then another link.
        await model.addAskedSource(first)
        let next = AskedSource(url: "https://example.com/b.json")
        model.askedSource = next
        await computer.release("POST sources")
        await adding.value
        XCTAssertEqual(model.askedSource?.id, next.id)
        let sent = await computer.count("POST sources")
        XCTAssertEqual(sent, 1)
    }

    // MARK: - Names that are long

    func testALongAddressIsNotCutOff() {
        func height(_ value: String, _ size: DynamicTypeSize) -> CGFloat {
            let row = SidelinkValueRow(title: "Apple Account", systemImage: "person", value: value).frame(width: 320).dynamicTypeSize(size)
            return UIHostingController(rootView: row).sizeThatFits(in: CGSize(width: 320, height: CGFloat.greatestFiniteMagnitude)).height
        }
        for size in [DynamicTypeSize.large, .accessibility3, .accessibility5] {
            XCTAssertGreaterThan(height("signing.for.the.whole.family@mail.example.com", size), height("a@b.c", size) + 5, "\(size)")
        }
    }

    // MARK: - Before an Apple Account goes

    private func twoAccounts() async throws -> AccountDTO {
        await computer.answer("GET accounts", .data("[\(StandInComputer.account("one")),\(StandInComputer.account("two"))]"))
        await model.refreshAll()
        return try XCTUnwrap(model.accounts.first)
    }

    func testTheQuestionSaysWhatTheComputerSays() async throws {
        let account = try await twoAccounts()
        await computer.answer("GET apple/accounts/one/removal", .data(#"{"message":"Remove one@example.com?","losses":["The install settings of Notes on Kitchen iPhone","The install settings of Notes on Test iPhone"]}"#))
        await model.askToRemove(account)
        let question = try XCTUnwrap(model.accountRemoval)
        let said = try await texts(AccountRemovalSheet(removal: question) {})
        for words in ["The install settings of Notes on Kitchen iPhone", "The install settings of Notes on Test iPhone", "Remove Apple Account", "Cancel"] {
            XCTAssertTrue(said.contains { $0.contains(words) }, "\(words) in \(said)")
        }
        let removed = await computer.count("DELETE apple/accounts/one")
        XCTAssertEqual(removed, 0)
    }

    func testAnOlderComputerCannotSayWhatGoes() async throws {
        let account = try await twoAccounts()
        await model.askToRemove(account)
        XCTAssertTrue(model.accountRemoval?.message.contains("too old to say") == true)
    }

    func testWithoutAnAnswerNobodyIsAsked() async throws {
        let account = try await twoAccounts()
        await computer.answer("GET apple/accounts/one/removal", .refusal(500, "Something went wrong."))
        await model.askToRemove(account)
        XCTAssertNil(model.accountRemoval)
        XCTAssertTrue(model.errorMessage?.contains("nothing was removed") == true, model.errorMessage ?? "none")
    }

    func testAChoiceMadeMeanwhileStays() async throws {
        await computer.answer("GET accounts", .data("[\(["b", "one", "c"].map { StandInComputer.account($0) }.joined(separator: ","))]"))
        await computer.answer("DELETE apple/accounts/one", .data("null"))
        await model.refreshAll()
        model.setPrimarySigningAccount("one", showConfirmation: false)
        await computer.hold("DELETE apple/accounts/one")
        let removal = Task { await model.deleteAppleAccount("one") }
        try await eventually("it is on its way") { await computer.count("DELETE apple/accounts/one") == 1 }
        model.setPrimarySigningAccount("c")
        await computer.answer("GET accounts", .data("[\(["b", "c"].map { StandInComputer.account($0) }.joined(separator: ","))]"))
        await computer.release("DELETE apple/accounts/one")
        await removal.value
        XCTAssertEqual(model.primarySigningAccountId, "c")
        XCTAssertEqual(model.toastMessage, "Apple Account removed")
    }

    func testTheNextOneTakesOverWhenNobodyChose() async throws {
        await computer.answer("DELETE apple/accounts/one", .data("null"))
        _ = try await twoAccounts()
        model.setPrimarySigningAccount("one", showConfirmation: false)
        await computer.answer("GET accounts", .data("[\(StandInComputer.account("two"))]"))
        await model.deleteAppleAccount("one")
        XCTAssertEqual(model.primarySigningAccountId, "two")
        XCTAssertEqual(model.toastMessage, "Apple Account removed. New installs use two@example.com now")
    }

    // MARK: - What is from before

    private func waiting(_ reason: String?, nextTryAt: String = "null") -> String {
        """
        [{"installedAppId":"x","bundleId":"com.example.app","appName":"Made-Up App","deviceUdid":"a","expiresAt":"2099-01-01T00:00:00.000Z","isExpired":false,
          "needsRefresh":true,"msUntilExpiry":3600000,"refreshInProgress":false,"waitsFor":\(reason.map { "\"\($0)\"" } ?? "null"),"nextTryAt":\(nextTryAt),"nextStep":"Old words."}]
        """
    }

    private func dueApp(_ reason: String? = "sign-in") async throws -> InstalledAppDTO {
        await computer.answer("GET apps", .data("[\(StandInComputer.app("x", on: "a"))]"))
        await computer.answer("GET auto-refresh-states", .data(waiting(reason)))
        await model.refreshAll()
        return try XCTUnwrap(model.installedApps.first)
    }

    func testAnOldWaitDoesNotSendAnybodyToASignIn() async throws {
        let app = try await dueApp()
        var said = try await texts(InstalledTab(model: model).installedAppCard(app))
        XCTAssertTrue(said.contains("Sign In Again"), "\(said)")

        await computer.answer("GET auto-refresh-states", .refusal(400, "Not now."))
        await model.refreshAllSilently()
        said = try await texts(InstalledTab(model: model).installedAppCard(app))
        XCTAssertFalse(said.contains("Sign In Again"), "\(said)")
        XCTAssertFalse(said.contains { $0.contains("Old words.") }, "\(said)")
        XCTAssertTrue(said.contains("Renew"), "\(said)")

        // Nobody knows either way now, so nobody is sent anywhere.
        let needed = await model.stillNeedsSignIn(app)
        XCTAssertFalse(needed)
        XCTAssertTrue(model.errorMessage?.contains("could not check") == true)
    }

    func testItLooksBeforeItSendsSomebodyToASignIn() async throws {
        let app = try await dueApp()
        var needed = await model.stillNeedsSignIn(app)
        XCTAssertTrue(needed)
        // Somebody signed in on the computer.
        await computer.answer("GET auto-refresh-states", .data(waiting(nil)))
        needed = await model.stillNeedsSignIn(app)
        XCTAssertFalse(needed)
        XCTAssertNotNil(model.toastMessage)
    }

    /// Apple has locked the account since then. Nobody is told that they are signed in, or sent to a sign-in that cannot work.
    func testWhatHelpsIsSaidForTheAccountAsItIsNow() async throws {
        let app = try await dueApp()
        await computer.answer("GET auto-refresh-states", .data(waiting("unlock")))
        let needed = await model.stillNeedsSignIn(app)
        XCTAssertFalse(needed)
        XCTAssertEqual(model.toastMessage, RenewalStop.unlock.instruction)
        await model.triggerRefresh(installId: "x")
        XCTAssertEqual(model.errorMessage, RenewalStop.unlock.instruction)

        // Only the computer knows from when on it is possible, and then its words count.
        await computer.answer("GET auto-refresh-states", .data(waiting("sign-in", nextTryAt: #""2099-01-01T00:00:00.000Z""#)))
        await model.triggerRefresh(installId: "x")
        XCTAssertEqual(model.errorMessage, "Old words.")

        // This account is settled on the computer, and there is no button for it here.
        await computer.answer("GET auto-refresh-states", .data(waiting("sign-in")))
        await computer.answer("GET accounts", .data(#"[{"id":"one","appleId":"one@example.com","teamId":"T","teamName":"Team","accountType":"free","status":"unauthenticated","needs":"unlock","waitsBecause":"SideLink was cut off."}]"#))
        await model.refreshAllSilently()
        await model.triggerRefresh(installId: "x")
        XCTAssertEqual(model.errorMessage, "SideLink was cut off. Then go on at your computer.")
        let sent = await computer.count("POST refresh")
        XCTAssertEqual(sent, 0)
    }

    func testRenewLooksBeforeItSendsSomebodyAway() async throws {
        _ = try await dueApp()
        await computer.answer("GET auto-refresh-states", .data(waiting(nil)))
        await computer.answer("POST refresh", .data(#"{"disposition":"accepted","job":null}"#))
        await model.triggerRefresh(installId: "x")
        let sent = await computer.count("POST refresh")
        XCTAssertEqual(sent, 1)
    }

    func testAnEmptyListOfOtherAppsSaysWhyItIsEmpty() async throws {
        _ = try await dueApp(nil)
        model.selectedDeviceUdid = "a"
        await computer.answer("GET devices/a/all-apps", .refusal(400, "The device is locked."))
        await model.refreshAllSilently()
        let said = try await texts(InstalledTab(model: model))
        XCTAssertTrue(said.contains { $0.contains("The device is locked.") }, "\(said)")
        XCTAssertTrue(said.contains("Try Again"), "\(said)")
    }

    // MARK: - Versions

    private struct Examples: Decodable {
        struct Offered: Decodable {
            let what: String
            let app: App
            let version: String?
            let downloadURL: String
        }

        struct App: Decodable {
            let version: String?
            let downloadURL: String?
            let versions: [[String: String]]?
        }

        let order: [[String]]
        let same: [[String]]
        let offered: [Offered]
    }

    /// The same examples as for the computer and the list of apps.
    private func examples() throws -> Examples {
        let file = URL(fileURLWithPath: #filePath).appendingPathComponent("../../../../tests/app-versions.json").standardizedFileURL
        return try JSONDecoder().decode(Examples.self, from: Data(contentsOf: file))
    }

    func testVersionsHaveTheSameOrderAsOnTheComputer() throws {
        let examples = try examples()
        XCTAssertGreaterThan(examples.order.count, 10)
        for pair in examples.order {
            XCTAssertEqual(AppVersion.compare(pair[0], pair[1]), .orderedAscending, "\(pair)")
            XCTAssertEqual(AppVersion.compare(pair[1], pair[0]), .orderedDescending, "\(pair)")
        }
        for pair in examples.same {
            XCTAssertEqual(AppVersion.compare(pair[0], pair[1]), .orderedSame, "\(pair)")
        }
    }

    func testASourceOffersTheSameVersionAsOnTheComputer() throws {
        for example in try examples().offered {
            var app: [String: Any] = ["name": "App", "bundleIdentifier": "com.example.app"]
            app["version"] = example.app.version
            app["downloadURL"] = example.app.downloadURL
            app["versions"] = example.app.versions
            let read = try JSONDecoder().decode(SourceAppDTO.self, from: JSONSerialization.data(withJSONObject: app))
            XCTAssertEqual(read.newestVersion, example.version, example.what)
            XCTAssertEqual(read.primaryDownloadURL, example.downloadURL, example.what)
        }
    }

    func testSearchOffersTheReleaseAndNotThePreview() async throws {
        let preview = StandInComputer.source("A", apps: StandInComputer.sourceApp(version: "1.0.0-1", link: "https://example.com/preview.ipa"))
        let release = StandInComputer.source("B", apps: StandInComputer.sourceApp(version: "1.0.0", link: "https://example.com/release.ipa"))
        await computer.answer("GET sources", .data("[\(preview),\(release)]"))
        await model.refreshSourceCatalogs()
        XCTAssertEqual(model.newestSourceApps.map(\.app.primaryDownloadURL), ["https://example.com/release.ipa"])
    }
}
