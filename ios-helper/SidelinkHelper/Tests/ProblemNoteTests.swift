import SwiftUI
import XCTest
@testable import SidelinkHelper

/// Whatever goes wrong after a press is said on the screen where it was pressed, and stays there.
/// The view that holds the tabs is drawn, and the note has to be what stands at the top of the picture.
/// Without a window the tabs themselves stay empty in it.
@MainActor
final class ProblemNoteTests: XCTestCase {
    private typealias Press = (name: String, press: @MainActor (HelperViewModel) async throws -> Void)

    private let onTheMainScreen: [Press] = [
        ("Check with Apple", { await $0.checkAppIdsWithApple() }),
        ("Delete App ID", { await $0.deleteAppId("a") }),
        ("Renew", { await $0.triggerRefresh(installId: "app") }),
        ("Renew all", { await $0.refreshAllApps() }),
        ("Deactivate", { await $0.deactivateInstalledApp("app") }),
        ("Reactivate", { await $0.reactivateInstalledApp("app") }),
        ("Stop tracking", { await $0.deleteInstalledApp("app") }),
        ("Choose in Files", { model in
            let file = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).ipa")
            try Data("x".utf8).write(to: file)
            _ = await model.importFile(at: file)
            try FileManager.default.removeItem(at: file)
        }),
        ("A link to a source", { await $0.addSourceFromDeepLink("https://example.com/source.json") }),
        ("A link to a source that is there", { model in
            model.sourceCatalogs = [try source()]
            await model.addSourceFromDeepLink("https://example.com/source.json")
        }),
        ("Remove a source", { model in
            model.sourceCatalogs = [try source()]
            await model.removeCustomSource("https://example.com/source.json")
        }),
        // Away from the computer these two end before the install sheet opens.
        ("Install a file", { await $0.startInstall(of: try appFile()) }),
        ("Install from a source", { await $0.installFromSource(try JSONDecoder().decode(SourceAppDTO.self, from: Data(#"{"name":"A","bundleIdentifier":"com.example.a"}"#.utf8)), sourceName: "Example") }),
        ("Use for new installs", { $0.setPrimarySigningAccount("nobody") }),
        ("Remove an Apple Account", { await $0.deleteAppleAccount("account") }),
        ("Open a task", { await $0.openDailyOperation(jobId: "job") }),
        ("Cancel a task", { await $0.cancelDailyOperation(jobId: "job", expectedRevision: 1, expectedUpdatedAt: "2026-01-01T00:00:00.000Z") }),
    ]

    /// Side by side, because the phone waits between its tries.
    private func withEveryPress(_ check: @escaping @MainActor (Press) async throws -> Void) async throws {
        let runs = onTheMainScreen.map { press in Task { try await check(press) } }
        for run in runs { try await run.value }
    }

    func testEveryPressSaysAboveTheScreenWhatWentWrongAndNoLookTakesItAway() async throws {
        try await withEveryPress { [self] name, press in
            let model = makeModel()
            XCTAssertFalse(try shows("No message", at: mainScreen(model)), "\(name): the picture has to tell")

            try await press(model)
            let said = try XCTUnwrap(model.errorMessage, "\(name) says nothing")
            XCTAssertTrue(try shows(said, at: mainScreen(model)), "\(name): \(said)")
            XCTAssertFalse(try shows(String(said.reversed()), at: mainScreen(model)), "\(name): any words would do")

            await lookAround(model)
            XCTAssertEqual(model.errorMessage, said, "\(name): a look took it away")
            XCTAssertTrue(try shows(said, at: mainScreen(model)), "\(name): \(said)")

            model.closeProblem()
            XCTAssertFalse(try shows(said, at: mainScreen(model)), "\(name): it cannot be closed")
        }
    }

    /// Away from the computer nothing gets as far as the request, and that has to be said too.
    func testTheSameWhenTheComputerDoesNotAnswer() async throws {
        try await withEveryPress { [self] name, press in
            let model = makeModel(answers: false)
            try await press(model)
            let said = try XCTUnwrap(model.errorMessage, "\(name) says nothing")
            await lookAround(model)
            XCTAssertTrue(try shows(said, at: mainScreen(model)), "\(name): \(said)")
        }
    }

    /// The sheet with the trusted sources has the same note. It cannot be drawn without a window.
    func testASheetSaysItItself() async throws {
        let presses: [(String, @MainActor (HelperViewModel) -> AnyView, @MainActor (HelperViewModel) async -> Void)] = [
            ("Import from a link", { AnyView(InstalledImportURLSheet(model: $0)) }, {
                $0.importURL = "https://example.com/a.ipa"
                $0.linkImportIsOpen = true
                await $0.importFromLink()?.value
            }),
            ("Add source", { AnyView(SourcesTab(model: $0).importSheet) }, {
                $0.sourceURLInput = "https://example.com/source.json"
                await $0.addCustomSource()
            }),
        ]
        for (name, sheet, press) in presses {
            let model = makeModel()
            await press(model)
            let said = try XCTUnwrap(model.errorMessage, "\(name) says nothing")
            await lookAround(model)
            XCTAssertTrue(try shows(said, at: sheet(model)), "\(name): \(said)")
        }
    }

    func testTheSavedListStaysBesideTheProblem() async {
        let model = makeModel()
        await model.checkAppIdsWithApple()
        XCTAssertEqual(model.errorMessage, Computer.problem)
        XCTAssertEqual(model.appIds.map(\.id), ["saved"])
    }

    func testASheetOpensWithoutAMessageFromBefore() async throws {
        let model = makeModel()
        await model.checkAppIdsWithApple()
        XCTAssertNotNil(model.errorMessage)
        _ = try pixels(Text("A sheet").keepsProblems(of: model))
        XCTAssertNil(model.errorMessage)
    }

    func testClosingTheInstallSheetClosesWhatItSaid() async throws {
        let model = makeModel()
        await model.startInstall(of: try appFile())
        XCTAssertTrue(model.installConsolePresented)
        XCTAssertNotNil(model.errorMessage)
        model.requestInstallConsoleClose()
        XCTAssertNil(model.errorMessage)
    }

    func testWhatCouldNotBeLoadedIsSaidUntilTheSameLoadWorks() async throws {
        let computer = Computer()
        let model = makeModel(computer)
        await computer.stop()

        // Nobody asked for this one.
        await model.refreshAllSilently()
        XCTAssertNil(model.loadProblem)

        await model.refreshAll()
        XCTAssertNil(model.errorMessage)
        let away = try XCTUnwrap(model.loadProblem)
        XCTAssertTrue(try shows(away, at: mainScreen(model)))
        XCTAssertFalse(try shows(away, at: mainScreen(model, tab: .today)), "Today says it itself")
        await computer.start()
        await model.refreshAllSilently()
        XCTAssertNil(model.loadProblem)

        // The computer in this test knows no certificates. Their page says so, until the same read works.
        await model.loadCertificates()
        let said = model.loadState(.certificates)
        XCTAssertNotNil(said.problem)
        XCTAssertNil(model.loadProblem)
        await model.refreshAll()
        await model.loadAppIds()
        XCTAssertEqual(model.loadState(.certificates), said)
    }

    func testLeavingAScreenIsNoProblem() async {
        let model = makeModel(answers: false)
        model.lastQuestionEnded(.answers)
        let loads: [@MainActor () async -> Void] = [
            { await model.loadCertificates() }, { await model.loadAppIds() }, { await model.loadHelperLogs() }, { await model.refreshAll() },
        ]
        for load in loads {
            let task = Task { await load() }
            task.cancel()
            await task.value
        }
        XCTAssertNil(model.loadProblem)
        for thing in [LoadedThing.certificates, .appIds, .logs, .files, .apps, .accounts, .devices, .sources] {
            XCTAssertEqual(model.loadState(thing), .loading, "\(thing)")
        }
        XCTAssertEqual(model.computer, .answers)
    }

    /// When Apple wants a code, the computer tells the phone to look again before it answers the press.
    func testWhatAppleSaidIsNotLostToALookThatCameInBetween() async throws {
        let computer = Computer()
        let model = makeModel(computer)
        await computer.holdTheCheck()
        let press = Task { await model.checkAppIdsWithApple() }
        await computer.checkArrived()
        await model.refreshAllSilently()
        await computer.answerTheCheck()
        await press.value
        XCTAssertEqual(model.errorMessage, Computer.problem)
        XCTAssertTrue(try shows(Computer.problem, at: mainScreen(model)))
    }

    // MARK: - Pictures

    private func mainScreen(_ model: HelperViewModel, tab: RootTab = .installed) -> some View {
        MainTabs(model: model, permissions: .shared, selectedTab: .constant(tab))
    }

    private let width: CGFloat = 390

    /// True when the top of the picture is the note with these words. A letter drawn for the first time
    /// can be a shade off, by 1 in 255.
    private func shows(_ text: String, at screen: some View) throws -> Bool {
        let note = try pixels(ProblemNote(text: text) {}.frame(width: width))
        XCTAssertGreaterThan(note.count, 0)
        let picture = try pixels(screen.frame(width: width, height: 600, alignment: .top))
        return picture.count >= note.count && zip(note, picture).allSatisfy { abs(Int($0) - Int($1)) <= 2 }
    }

    private func pixels(_ view: some View) throws -> Data {
        let image = try XCTUnwrap(ImageRenderer(content: view.environment(\.colorScheme, .light)).cgImage)
        let bytesPerRow = image.width * 4
        var data = Data(count: bytesPerRow * image.height)
        try data.withUnsafeMutableBytes { bytes in
            let context = try XCTUnwrap(CGContext(
                data: bytes.baseAddress, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: bytesPerRow,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ))
            context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        }
        return data
    }

    // MARK: - The phone and the computer

    /// Everything that loads by itself. Some of it works here, and some does not.
    private func lookAround(_ model: HelperViewModel) async {
        await model.refreshAllSilently()
        await model.refreshAll()
        await model.refreshOperationActivity()
        await model.refreshTrustedSources()
        await model.refreshSourceCatalogs()
        await model.loadAppIds()
        await model.loadCertificates()
        await model.loadHelperLogs()
    }

    private func makeModel(answers: Bool = true) -> HelperViewModel {
        makeModel(Computer(isAway: !answers))
    }

    private func makeModel(_ computer: Computer) -> HelperViewModel {
        let credentials = LifecyclePairingCredentialStore()
        let model = HelperViewModel(
            api: APIClient(transport: { try await computer.handle($0) }),
            sseClient: LifecycleSSEStream(),
            loadStoredPairingIdentity: credentials.load,
            storePairingIdentity: credentials.store,
            revokeStoredPairingIdentity: credentials.revoke,
            startLongLivedServices: false
        )
        model.backendURL = "http://127.0.0.1:4010"
        model.replacePairingIdentity(baseURL: model.backendURL, token: "test-token")
        return model
    }
}

private func appFile() throws -> IpaArtifactDTO {
    try JSONDecoder().decode(IpaArtifactDTO.self, from: Data(#"{"id":"file","originalName":"a.ipa","bundleName":"A","bundleId":"com.example.a","bundleShortVersion":"1.0","warnings":[]}"#.utf8))
}

private func source() throws -> SourceCatalog {
    let manifest = try JSONDecoder().decode(SourceManifestDTO.self, from: Data(#"{"name":"Example","apps":[]}"#.utf8))
    return SourceCatalog(sourceId: "source", sourceURL: "https://example.com/source.json", manifest: manifest, isBuiltIn: false)
}

/// Lets the phone read, and says no to everything it wants changed or asked at Apple.
private actor Computer {
    static let problem = "Apple wants a code. Open Settings, sign in to your Apple Account there and enter it."

    private var isAway: Bool
    private var isHolding = false
    private var hasChecked = false
    private var held: CheckedContinuation<Void, Never>?
    private var arrived: CheckedContinuation<Void, Never>?

    init(isAway: Bool = false) { self.isAway = isAway }

    func stop() { isAway = true }
    func start() { isAway = false }
    func holdTheCheck() { isHolding = true }
    func checkArrived() async { if held == nil { await withCheckedContinuation { arrived = $0 } } }
    func answerTheCheck() { held?.resume(); held = nil }

    func handle(_ request: URLRequest) async throws -> (Data, URLResponse) {
        if isAway { throw URLError(.cannotConnectToHost) }
        let saved = #"{"id":"saved","accountId":"b","teamId":"T","bundleId":"com.example.a","name":"A","originalBundleId":"com.example.a","createdAt":""}"#
        if request.url?.query == "sync=true&signIn=true" {
            if isHolding {
                await withCheckedContinuation { continuation in
                    held = continuation
                    arrived?.resume()
                    arrived = nil
                }
            }
            hasChecked = true
            return answer(request, 200, #"{"ok":true,"data":[\#(saved)],"problem":"\#(Self.problem)"}"#)
        }
        // The computer saves what it finds at Apple before it answers.
        if hasChecked, request.url?.path == "/api/helper/app-ids" { return answer(request, 200, #"{"ok":true,"data":[\#(saved)]}"#) }
        if request.httpMethod ?? "GET" != "GET" {
            return answer(request, 500, #"{"ok":false,"code":"INTERNAL_ERROR","error":"Something went wrong on your computer."}"#)
        }
        return immediateFullRefreshResponse(for: request, token: "test-token")
    }

    private func answer(_ request: URLRequest, _ status: Int, _ body: String) -> (Data, URLResponse) {
        (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!)
    }
}
