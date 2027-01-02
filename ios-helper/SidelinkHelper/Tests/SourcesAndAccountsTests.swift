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

    private let fileA = "https://example.com/a.ipa", fileB = "https://example.com/b.ipa"

    /// The import of A is on its way, as after a press in the open sheet.
    private func startImport() async throws -> Task<Void, Never> {
        await computer.answer("POST ipas/import-url", .data(StandInComputer.file("a")))
        await computer.hold("POST ipas/import-url")
        model.linkImportIsOpen = true
        model.importURL = fileA
        let started = try XCTUnwrap(model.importFromLink())
        try await eventually("A is on its way") { await computer.count("POST ipas/import-url") == 1 }
        return started
    }

    /// Wherever somebody is when it ends, and whatever they have typed by then: it is said once, and in the right place.
    func testEveryEndOfAnImportIsToldOnce() async throws {
        enum Place: CaseIterable { case inTheSheet, outside, inOneOpenedSince }
        for place in Place.allCases { for hasNextLink in [false, true] { for works in [true, false] {
            let what = "\(place), next link: \(hasNextLink), works: \(works)"
            model.toastMessage = nil
            let before = await computer.count("POST ipas/import-url")
            await computer.answer("POST ipas/import-url", works ? .data(StandInComputer.file("a")) : .refusal(400, "Not now."))
            await computer.hold("POST ipas/import-url")
            model.linkImportIsOpen = true
            model.importURL = fileA
            let ended = try XCTUnwrap(model.importFromLink(), what)
            try await eventually("A is on its way") { await computer.count("POST ipas/import-url") == before + 1 }
            if place != .inTheSheet { model.linkImportIsOpen = false }
            if place == .inOneOpenedSince { model.linkImportIsOpen = true }
            if hasNextLink { model.importURL = fileB }
            await computer.release("POST ipas/import-url")
            await ended.value

            let isOutside = place == .outside
            XCTAssertEqual(model.fileFromLink?.id, works && !isOutside && !hasNextLink ? "a" : nil, what)
            XCTAssertEqual(model.linkImportNews, works && !isOutside && hasNextLink ? "Made-Up App is in Library now." : nil, what)
            XCTAssertEqual(model.toastMessage, works && isOutside ? "Made-Up App is in Library now" : nil, what)
            XCTAssertEqual(model.errorMessage, works ? nil : isOutside ? "The app file from your link did not arrive. Not now." : "Not now.", what)
            XCTAssertEqual(model.linkImportIsOpen, !isOutside && !(works && !hasNextLink), "Its page opens when the sheet is closed. \(what)")
            XCTAssertEqual(model.importURL, hasNextLink ? fileB : works ? "" : fileA, what)
            XCTAssertFalse(model.isImportingFromLink, what)
            model.fileFromLink = nil
            model.linkImportIsOpen = false
            XCTAssertNil(model.linkImportNews, what)
        } } }
    }

    /// Two presses, before anything could happen in between.
    func testOnePressIsOneImport() async throws {
        let first = try await startImport()
        XCTAssertNil(model.importFromLink())
        await computer.release("POST ipas/import-url")
        await first.value
        let sent = await computer.count("POST ipas/import-url")
        XCTAssertEqual(sent, 1)
        XCTAssertNotNil(model.importFromLink(), "The next one can begin")
    }

    /// An import can take minutes, and a look at everything is no import.
    func testAnImportAndALookDoNotWaitForEachOther() async throws {
        let first = try await startImport()
        XCTAssertFalse(model.isLoading, "Everything else can still be pressed")
        await computer.release("POST ipas/import-url")
        await first.value
        await computer.hold("GET status")
        let look = Task { await model.refreshAll() }
        try await eventually("it looks") { model.isLooking }
        XCTAssertFalse(model.isImportingFromLink)
        XCTAssertFalse(model.isLoading)
        await computer.release("GET status")
        await look.value
        XCTAssertFalse(model.isLooking)
    }

    func testAnImportEndsWithItsPairing() async throws {
        let first = try await startImport()
        model.clearPairing()
        XCTAssertFalse(model.isImportingFromLink)
        // Paired again, and the next one is on its way when the first one ends.
        model.replacePairingIdentity(baseURL: "http://127.0.0.1:4010", token: "test-token")
        model.linkImportIsOpen = false
        model.importURL = fileB
        let second = try XCTUnwrap(model.importFromLink())
        try await eventually("B is on its way") { await computer.count("POST ipas/import-url") == 2 }
        await computer.answerHeld(1, of: "POST ipas/import-url", .data(StandInComputer.file("a")))
        await first.value
        XCTAssertTrue(model.isImportingFromLink, "The end of the first one is not the end of the second")
        XCTAssertNil(model.errorMessage)
        XCTAssertNil(model.toastMessage)
        XCTAssertNil(model.fileFromLink)
        await computer.release("POST ipas/import-url")
        await second.value
        XCTAssertEqual(model.toastMessage, "Made-Up App is in Library now")
    }

    /// Drawn and pressed. The computer goes on loading the file, so the app waits for it too and sends nothing again.
    func testClosingTheSheetDoesNotEndTheImport() async throws {
        await computer.answer("POST ipas/import-url", .data(StandInComputer.file("a")))
        await computer.hold("POST ipas/import-url")
        model.linkImportIsOpen = true
        model.importURL = fileA
        let sheet = try ScreenReader(InstalledImportURLSheet(model: model))
        try await sheet.settle()
        XCTAssertTrue(sheet.texts().contains("Cancel"))
        try sheet.press("Import App File")
        try await eventually("it is on its way") { await computer.count("POST ipas/import-url") == 1 }
        try await sheet.settle()
        XCTAssertTrue(sheet.texts().contains("Close"), "Nothing is cancelled: \(sheet.texts())")
        sheet.close()
        try await Task.sleep(nanoseconds: 300_000_000)

        let again = try ScreenReader(InstalledImportURLSheet(model: model))
        defer { again.close() }
        try await again.settle()
        XCTAssertTrue(again.texts().contains("Importing"), "\(again.texts())")
        model.importURL = fileB
        await computer.release("POST ipas/import-url")
        try await eventually("the sheet that is open now says where A is") { again.texts().contains { $0.contains("Made-Up App is in Library now.") } }
        XCTAssertTrue(again.texts().contains("Cancel"))
        XCTAssertEqual(model.ipas.map(\.id), ["a"])
        XCTAssertEqual(model.importURL, fileB)
        let sent = await computer.count("POST ipas/import-url")
        XCTAssertEqual(sent, 1)
    }

    /// Drawn while the phone looks at everything.
    func testTheSheetShowsOnlyItsOwnImport() async throws {
        await computer.hold("GET status")
        let look = Task { await model.refreshAll() }
        try await eventually("it looks") { model.isLooking }
        let sheet = try await texts(InstalledImportURLSheet(model: model))
        XCTAssertTrue(sheet.contains("Import App File") && sheet.contains("Cancel"), "\(sheet)")
        XCTAssertFalse(sheet.contains("Importing"), "\(sheet)")
        await computer.release("GET status")
        await look.value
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

    private func waiting(_ reason: String?) -> String {
        """
        [{"installedAppId":"x","bundleId":"com.example.app","appName":"Made-Up App","deviceUdid":"a","expiresAt":"2099-01-01T00:00:00.000Z","isExpired":false,
          "needsRefresh":true,"msUntilExpiry":3600000,"refreshInProgress":false,"waitsFor":\(reason.map { "\"\($0)\"" } ?? "null"),"nextStep":"Old words."}]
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
            let downloadURL: String?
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
        // The computer's own rule for the last one is on its way, so it is not in the common examples yet.
        let noFile = try decoded(Examples.Offered.self, #"{"what":"nothing without a file, whatever version is named","app":{"version":"2.0","versions":[{"version":"2.0","downloadURL":""}]},"version":null,"downloadURL":null}"#)
        for example in try examples().offered + [noFile] {
            var app: [String: Any] = ["name": "App", "bundleIdentifier": "com.example.app"]
            app["version"] = example.app.version
            app["downloadURL"] = example.app.downloadURL
            app["versions"] = example.app.versions
            let read = try JSONDecoder().decode(SourceAppDTO.self, from: JSONSerialization.data(withJSONObject: app))
            XCTAssertEqual(read.newestVersion, example.version, example.what)
            XCTAssertEqual(read.primaryDownloadURL, example.downloadURL ?? "", example.what)
        }
    }

    /// Somebody wants to install the app, so the newest version that can be installed counts.
    func testAVersionWithoutAFileHidesNoneThatCanBeInstalled() async throws {
        let announced = StandInComputer.source("A", apps: StandInComputer.sourceApp(version: "2.0", link: ""))
        let there = StandInComputer.source("B", apps: StandInComputer.sourceApp(version: "1.0", link: "https://example.com/1.ipa"))
        for list in ["[\(announced),\(there)]", "[\(there),\(announced)]"] {
            await computer.answer("GET sources", .data(list))
            await model.refreshSourceCatalogs()
            XCTAssertEqual(model.newestSourceApps.map(\.app.primaryDownloadURL), ["https://example.com/1.ipa"])
            XCTAssertEqual(model.newestSourceApps.map(\.app.displayVersion), ["1.0"])
        }
        // Also when the one that can be installed does not say which version it is.
        let unnamed = StandInComputer.source("C", apps: StandInComputer.sourceApp(version: "", link: "https://example.com/some.ipa"))
        for list in ["[\(announced),\(unnamed)]", "[\(unnamed),\(announced)]"] {
            await computer.answer("GET sources", .data(list))
            await model.refreshSourceCatalogs()
            XCTAssertEqual(model.newestSourceApps.map(\.app.primaryDownloadURL), ["https://example.com/some.ipa"])
        }
        await computer.answer("GET sources", .data("[\(announced)]"))
        await model.refreshSourceCatalogs()
        XCTAssertEqual(model.newestSourceApps.map(\.app.newestVersion), [nil], "It is still listed")
    }

    /// The size is of the file that can be installed, or there is none.
    func testTheSizeBelongsToTheFile() throws {
        for (app, size) in [
            (#"{"name":"App","bundleIdentifier":"com.example.app","version":"2.0","size":5,"versions":[{"version":"2.0","downloadURL":"","size":8192}]}"#, nil),
            (#"{"name":"App","bundleIdentifier":"com.example.app","version":"1.0","downloadURL":"https://example.com/1.ipa","size":5,"versions":[{"version":"2.0","downloadURL":"","size":8192}]}"#, 5),
            (#"{"name":"App","bundleIdentifier":"com.example.app","version":"1.0","downloadURL":"https://example.com/1.ipa","size":5,"versions":[{"version":"2.0","downloadURL":"https://example.com/2.ipa"}]}"#, nil),
            (#"{"name":"App","bundleIdentifier":"com.example.app","version":"1.0","versions":[{"version":"2.0","downloadURL":"https://example.com/2.ipa","size":8192}]}"#, 8192),
        ] as [(String, Double?)] {
            XCTAssertEqual(try decoded(SourceAppDTO.self, app).offeredSize, size, app)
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
