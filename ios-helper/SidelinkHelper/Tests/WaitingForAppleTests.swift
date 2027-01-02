import SwiftUI
import XCTest
@testable import SidelinkHelper

/// The computer can need minutes before it answers a sign-in, and the phone can lose that answer: somebody leaves the app,
/// or the connection breaks off.
@MainActor
final class WaitingForAppleTests: XCTestCase {
    private let computer = StandInComputer()
    private let (url, token) = ("http://127.0.0.1:4010", "test-token")
    private typealias Press = @MainActor (HelperViewModel) async -> Void

    override func tearDown() async throws {
        BackgroundTime.isInFront = { true }
    }

    private func account(_ status: String, needs: String = "null", because why: String = "", at time: String = "2027-01-01T10:00:00.000Z") -> String {
        #"{"id":"one","appleId":"one@example.com","teamId":"T","teamName":"Team","accountType":"free","status":"\#(status)","needs":\#(needs),"waitsBecause":"\#(why)","lastAuthAt":"\#(time)"}"#
    }

    private func challenge(_ codesSent: Int = 1, problem: String = "null") -> String {
        #"{"requires2FA":true,"id":"request","msLeft":600000,"authType":"trustedDeviceSecondaryAuth","trustedPhoneNumbers":[],"codesSent":\#(codesSent),"codeHint":"Look at your other devices.","codeProblem":\#(problem)}"#
    }

    private func pending(_ request: String, _ model: HelperViewModel) throws -> PendingAppleAuthContext {
        PendingAppleAuthContext(mode: .signIn, appleId: "one@example.com", password: "secret", accountId: nil, pairing: model.currentPairingIdentity()).updated(with: try decoded(HelperAppleAuthPayloadDTO.self, request))
    }

    private let typed: Press = { await $0.signInAppleAccount(appleId: "One@example.com", password: "secret") }
    private let saved: Press = { await $0.reauthenticateAppleAccount(accountId: "one") }

    /// A model that knows this account, and then the computer says `after`. Its answer to the press is lost.
    private func afterSilence(_ before: String?, _ after: StandInComputer.Answer, _ press: Press) async -> HelperViewModel {
        await computer.answer("GET accounts", .data("[\(before ?? "")]"), after)
        for call in ["POST apple/signin", "POST apple/accounts/one/reauth"] { await computer.answer(call, .late) }
        let model = pairedModel(computer)
        await model.refreshAll()
        await press(model)
        return model
    }

    // MARK: - As long as the computer can need

    func testOnlyWhatWaitsForAppleWaitsEightMinutes() async throws {
        XCTAssertEqual(APIClient.appleConfiguration.timeoutIntervalForRequest, 480)
        XCTAssertEqual(APIClient.appleConfiguration.timeoutIntervalForResource, 480)
        XCTAssertFalse(APIClient.appleConfiguration.waitsForConnectivity, "a password goes now or not at all")

        let forApple = StandInComputer()
        let api = APIClient(transport: { [computer] in try await computer.handle($0) }, appleTransport: { try await forApple.handle($0) })
        for call in ["POST apple/signin", "POST apple/2fa", "POST apple/2fa/sms", "POST apple/2fa/resend", "POST apple/accounts/one/reauth", "POST apple/accounts/one/reauth/2fa"] { await forApple.answer(call, .late) }
        _ = try? await api.signInAppleAccount(baseURL: url, token: token, appleId: "a", password: "p")
        _ = try? await api.submitAppleAccount2FA(baseURL: url, token: token, appleId: "a", password: "p", code: "123456", requestId: "r")
        _ = try? await api.requestAppleSMS(baseURL: url, token: token, appleId: "a", requestId: "r", phoneId: 1)
        _ = try? await api.requestNewAppleCode(baseURL: url, token: token, appleId: "a", requestId: "r")
        _ = try? await api.reauthenticateAppleAccount(baseURL: url, token: token, accountId: "one")
        _ = try? await api.submitAppleAccountReauth2FA(baseURL: url, token: token, accountId: "one", code: "123456", requestId: "r")
        // These only ask the computer.
        _ = try? await api.openAppleCode(baseURL: url, token: token, accountId: "one")
        _ = try? await api.listAccounts(baseURL: url, token: token)
        let calls = await forApple.requests.map(\.call)
        XCTAssertEqual(calls, ["POST apple/signin", "POST apple/2fa", "POST apple/2fa/sms", "POST apple/2fa/resend", "POST apple/accounts/one/reauth", "POST apple/accounts/one/reauth/2fa"])
    }

    /// iOS takes the time back when somebody is away for long. The answer cannot come any more then.
    func testTheTimeInTheBackgroundEndsLikeALostConnection() async throws {
        var runOut: (@MainActor @Sendable () -> Void)?
        var ended: [Int] = []
        let waits = Task {
            try await BackgroundTime.keep(begin: { runOut = $0; return UIBackgroundTaskIdentifier(rawValue: 7) }, end: { ended.append($0.rawValue) }) {
                try await Task.sleep(nanoseconds: 5_000_000_000)
            }
        }
        try await eventually("it has begun") { runOut != nil }
        runOut?()
        XCTAssertEqual(ended, [7], "right away, or iOS ends the app")
        do {
            try await waits.value
            XCTFail("There was no answer")
        } catch {
            XCTAssertEqual((error as? URLError)?.code, .networkConnectionLost)
        }
        XCTAssertEqual(ended, [7])

        let answer = try await BackgroundTime.keep(begin: { _ in UIBackgroundTaskIdentifier(rawValue: 8) }, end: { ended.append($0.rawValue) }) { "answer" }
        XCTAssertEqual(answer, "answer")
        XCTAssertEqual(ended, [7, 8])
    }

    // MARK: - A sign-in without an answer

    func testItIsSignedInByNow() async throws {
        let (before, now) = (account("unauthenticated", needs: #""sign-in""#, because: "x"), account("active", at: "2027-01-01T11:00:00.000Z"))
        for (what, known, press, says) in [
            ("a new one", nil, typed, "Apple Account added. New installs use it"), ("typed again", before, typed, "Signed in to Apple"), ("with what is saved", before, saved, "Signed in to Apple"),
            ("one that worked before as well", account("active"), typed, "Signed in to Apple"),
        ] as [(String, String?, Press, String)] {
            let model = await afterSilence(known, .data("[\(now)]"), press)
            defer { model.clearPairing() }
            XCTAssertEqual(model.toastMessage, says, what)
            XCTAssertNil(model.errorMessage, what)
            XCTAssertNil(model.appleSignInProblem(for: "one@example.com"), what)
            XCTAssertTrue(model.appleErrands.isEmpty, what)
        }
        let sent = [await computer.count("POST apple/signin"), await computer.count("POST apple/accounts/one/reauth")]
        XCTAssertEqual(sent, [3, 1], "each press has gone out once")
    }

    func testItHasACodeOpenByNow() async throws {
        await computer.answer("POST apple/accounts/one/code-request", .data(challenge()))
        for press in [typed, saved] {
            let model = await afterSilence(account("unauthenticated", needs: #""sign-in""#, because: "x"), .data("[\(account("requires_2fa", needs: #""code""#))]"), press)
            defer { model.clearPairing() }
            XCTAssertEqual(model.appleCode(for: "one@example.com")?.requestId, "request")
            XCTAssertEqual(model.appleCode(for: "one@example.com")?.mode, .reauth)
            XCTAssertNil(model.errorMessage)
        }
    }

    /// An account that only works as before says nothing about this sign-in. Nor does a computer that is out of reach.
    func testNobodyKnowsSoTheSameSignInLeadsThere() async throws {
        for (what, before, after) in [("still at it", nil, .data("[]")), ("out of reach", nil, .late), ("as before", account("active"), .data("[\(account("active"))]"))] as [(String, String?, StandInComputer.Answer)] {
            let model = await afterSilence(before, after, typed)
            defer { model.clearPairing() }
            XCTAssertEqual(model.appleSignInProblem(for: "one@example.com"), HelperViewModel.noAnswerToSignIn, what)
            XCTAssertTrue(model.appleCodes.isEmpty, what)
            await computer.answer("POST apple/signin", .data(challenge()))
            await typed(model)
            XCTAssertEqual(model.appleCode(for: "one@example.com")?.mode, .signIn, what)
            XCTAssertNil(model.errorMessage, what)
        }
    }

    func testItDidNotWorkAndTheAccountSaysWhy() async throws {
        let refused = "Apple refused the saved password. SideLink does not send it again."
        let model = await afterSilence(account("unauthenticated", needs: #""sign-in""#, because: "x"), .data("[\(account("session_expired", needs: #""password""#, because: refused))]"), saved)
        defer { model.clearPairing() }
        XCTAssertEqual(model.appleSignInProblem(for: "one@example.com"), refused)
    }

    // MARK: - A code without an answer

    func testWhatBecameOfACodeIsSaidOnce() async throws {
        let submits: Press = { await $0.submitAppleCode("482913", for: "one@example.com") }
        let asks: Press = { await $0.requestNewAppleCode(for: "one@example.com") }
        let over = HelperViewModel.appleCodeIsOver, nobodyKnows = HelperViewModel.noAnswerAboutCode
        for (what, press, state, says, news, isOpen) in [
            ("it is right", submits, #"{"request":null,"isSignedIn":true}"#, nil, nil, false), ("it is over", submits, #"{"request":null,"isSignedIn":false}"#, over, nil, false),
            ("nobody knows", submits, #"{"request":\#(challenge()),"isSignedIn":false}"#, nobodyKnows, nil, true),
            ("the new one is on its way", asks, #"{"request":\#(challenge(2)),"isSignedIn":false}"#, nil, "Apple sent a new code.", true), ("none was sent", asks, #"{"request":\#(challenge()),"isSignedIn":false}"#, nobodyKnows, nil, true),
        ] as [(String, Press, String, String?, String?, Bool)] {
            await computer.answer("GET accounts", .data("[\(account("active"))]"))
            await computer.answer("GET apple/code-requests/request", .data(state))
            for call in ["POST apple/2fa", "POST apple/2fa/resend"] { await computer.answer(call, .late) }
            let model = pairedModel(computer)
            defer { model.clearPairing() }
            model.openAppleCode(PendingAppleAuthContext(mode: .signIn, appleId: "one@example.com", password: "secret", accountId: nil, pairing: model.currentPairingIdentity()).updated(with: try decoded(HelperAppleAuthPayloadDTO.self, challenge())))
            await press(model)
            XCTAssertEqual(model.appleSignInProblem(for: "one@example.com"), says, what)
            XCTAssertEqual(model.appleCode(for: "one@example.com")?.news, news, what)
            XCTAssertEqual(model.appleCode(for: "one@example.com") != nil, isOpen, what)
            XCTAssertNil(model.goingOn(with: "one@example.com"), what)
        }
    }

    /// The computer could not get Apple to send one. That says more than that the phone heard nothing.
    func testWhyAppleSentNoNewCodeIsSaidAlsoWhenTheAnswerWasLost() async throws {
        let why = "Apple did not send a code to your devices."
        await computer.answer("GET apple/code-requests/request", .data(#"{"request":\#(challenge(problem: "\"\(why)\"")),"isSignedIn":false}"#))
        await computer.answer("POST apple/2fa/resend", .late)
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        model.openAppleCode(try pending(challenge(), model))
        await model.requestNewAppleCode(for: "one@example.com")
        XCTAssertNil(model.appleCode(for: "one@example.com")?.error)
        XCTAssertEqual(model.appleCode(for: "one@example.com")?.codeProblem, why)
    }

    /// Version 0.8.6 gives its requests no number, so it cannot be asked about one. Its list says who is signed in.
    func testAnOlderComputerSaysWithItsListWhatBecameOfACode() async throws {
        let older = #"{"requires2FA":true,"authType":"trustedDeviceSecondaryAuth","trustedPhoneNumbers":[]}"#
        let waits = account("requires_2fa", needs: #""code""#), signedIn = account("active", at: "2027-01-01T11:00:00.000Z")
        for (what, known, now, toast, says, isOpen) in [
            ("it is right", waits, signedIn, "Signed in to Apple", nil, false), ("it is right for a new account", nil, signedIn, "Apple Account added. New installs use it", nil, false),
            ("nobody knows", waits, waits, nil, HelperViewModel.noAnswerAboutCode, true), ("it is over", waits, account("unauthenticated", needs: #""sign-in""#, because: "x"), nil, HelperViewModel.appleCodeIsOver, false),
        ] as [(String, String?, String, String?, String?, Bool)] {
            await computer.answer("GET accounts", .data("[\(known ?? "")]"), .data("[\(now)]"))
            await computer.answer("POST apple/2fa", .late)
            let model = pairedModel(computer)
            defer { model.clearPairing() }
            await model.refreshAll()
            model.openAppleCode(try pending(older, model))
            await model.submitAppleCode("482913", for: "one@example.com")
            XCTAssertEqual(model.toastMessage, toast, what)
            XCTAssertEqual(model.appleSignInProblem(for: "one@example.com"), says, what)
            XCTAssertEqual(model.appleCode(for: "one@example.com") != nil, isOpen, what)
        }
    }

    // MARK: - Nobody waits any more

    /// That says nothing about the computer, so nobody reads iOS's words for it.
    func testACancellationHasNoWords() async throws {
        await computer.answer("GET accounts", .data("[\(account("unauthenticated", needs: #""sign-in""#, because: "x"))]"))
        for call in ["POST apple/signin", "POST apple/accounts/one/reauth", "POST apple/accounts/one/code-request", "POST apple/2fa"] { await computer.answer(call, .cancelled) }
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await model.refreshAll()
        for press in [typed, saved, { await $0.reauthenticateAppleAccount(accountId: "one", onlyOpensCode: true) }] {
            await press(model)
            XCTAssertNil(model.errorMessage)
            XCTAssertNil(model.appleSignInProblem(for: "one@example.com"))
        }
        model.openAppleCode(try pending(challenge(), model))
        await model.submitAppleCode("482913", for: "one@example.com")
        XCTAssertNil(model.errorMessage)
        XCTAssertNotNil(model.appleCode(for: "one@example.com"))
    }

    /// A sign-in at the computer before can go on for minutes. Here nobody signs in.
    func testNothingOfItOutlivesThePairing() async throws {
        await computer.answer("GET accounts", .data("[\(account("active"))]"))
        await computer.answer("POST apple/accounts/one/reauth", .over("Enter it once more.", code: "APPLE_REAUTH_REQUIRED"))
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await model.refreshAll()
        await saved(model)
        XCTAssertEqual(model.applePasswordsToType, ["one"])
        await computer.answer("POST apple/signin", .data(challenge()))
        await computer.hold("POST apple/signin")
        let press = Task { await typed(model) }
        try await eventually("it is on its way") { await self.computer.count("POST apple/signin") == 1 }

        model.clearPairing()
        model.replacePairingIdentity(baseURL: "http://127.0.0.1:4011", token: "another-token")
        XCTAssertTrue(model.appleErrands.isEmpty)
        XCTAssertNil(model.goingOn(with: "one@example.com"))
        XCTAssertEqual(model.applePasswordsToType, [])
        await computer.release("POST apple/signin")
        await press.value
        XCTAssertTrue(model.appleCodes.isEmpty)
        XCTAssertNil(model.errorMessage)
    }

    // MARK: - Away from the app

    func testItLooksOnlyWhenSomebodyIsBack() async throws {
        var isInFront = true
        BackgroundTime.isInFront = { isInFront }
        await computer.answer("GET accounts", .data("[]"), .data("[\(account("active", at: "2027-01-01T11:00:00.000Z"))]"))
        await computer.answer("POST apple/signin", .late)
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await model.refreshAll()
        await computer.hold("POST apple/signin")
        let press = Task { await typed(model) }
        try await eventually("it is on its way") { await self.computer.count("POST apple/signin") == 1 }
        XCTAssertEqual(model.goingOn(with: "one@example.com"), .signsIn)
        isInFront = false
        await computer.release("POST apple/signin")
        try await Task.sleep(nanoseconds: 200_000_000)
        let read = await computer.count("GET accounts")
        XCTAssertEqual(read, 1, "the phone cannot ask from there")
        XCTAssertNil(model.errorMessage)
        isInFront = true
        NotificationCenter.default.post(name: UIApplication.willEnterForegroundNotification, object: nil)
        await press.value
        XCTAssertEqual(model.toastMessage, "Apple Account added. New installs use it")
    }

    // MARK: - On the screen

    private let waitingWords = "Signing in to Apple. The first time this can take a minute, and longer on a slow connection."

    func testTheSheetSaysHowLongItCanTakeAlsoWhenItIsOpenedAgain() async throws {
        let known = account("unauthenticated", needs: #""sign-in""#, because: "x")
        let form = AppleAccountSheetMode.form(try decoded(AccountDTO.self, known))
        for (press, mode, accounts) in [(typed, .add, ""), (typed, form, known), (saved, .reauth(accountId: "one", opensCode: true), known)] as [(Press, AppleAccountSheetMode, String)] {
            await computer.answer("GET accounts", .data("[\(accounts)]"))
            for call in ["POST apple/signin", "POST apple/accounts/one/reauth"] {
                await computer.answer(call, .data(challenge()))
                await computer.hold(call)
            }
            await computer.answer("POST apple/accounts/one/code-request", .data(challenge()))
            await computer.hold("POST apple/accounts/one/code-request")
            let model = pairedModel(computer)
            defer { model.clearPairing() }
            await model.refreshAll()
            let waits = Task { await press(model) }
            try await eventually("it is on its way") { model.goingOn(with: "one@example.com") == .signsIn }
            let sheet = try ScreenReader(AppleAccountSheet(model: model, mode: mode))
            defer { sheet.close() }
            try await sheet.settle()
            XCTAssertTrue(sheet.texts().contains { $0.contains(waitingWords) }, "\(sheet.texts())")
            for call in ["POST apple/signin", "POST apple/accounts/one/reauth", "POST apple/accounts/one/code-request"] { await computer.release(call) }
            await waits.value
            try await sheet.settle()
            XCTAssertTrue(sheet.texts().contains("Submit Code"), "\(sheet.texts())")
            XCTAssertFalse(sheet.texts().contains { $0.contains(waitingWords) }, "\(sheet.texts())")
        }
    }

    /// Over a page, so it can close.
    private struct Opened: View {
        let model: HelperViewModel
        let mode: AppleAccountSheetMode
        @State private var isOpen = true
        var body: some View { Color.clear.sheet(isPresented: $isOpen) { AppleAccountSheet(model: model, mode: mode) } }
    }

    /// Somebody has started a sign-in with another password since this list was read. Its code is not for this account's button.
    func testACodeThatBelongsToAnotherPasswordLeadsToThePassword() async throws {
        let why = "Apple wants a code for a sign-in with another password. Enter that password once more, and then the code."
        await computer.answer("GET accounts", .data("[\(account("requires_2fa", needs: #""code""#))]"), .data("[\(account("requires_2fa", needs: #""password""#, because: why))]"))
        await computer.answer("POST apple/accounts/one/code-request", .data("null"))
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await model.refreshAll()
        let sheet = try ScreenReader(Opened(model: model, mode: .signIn(to: try XCTUnwrap(model.accounts.first))))
        defer { sheet.close() }
        try await eventually("the form is there") { sheet.texts().contains("Sign In to Apple") }
        try await sheet.settle(1)
        XCTAssertEqual(sheet.texts().filter { $0 == why }.count, 1, "\(sheet.texts())")
        XCTAssertFalse(sheet.texts().contains(HelperViewModel.appleCodeIsOver), "\(sheet.texts())")
        XCTAssertNil(model.errorMessage)
    }

    // MARK: - A sign-in belongs to the app and not to its sheet

    /// A page that opens its sheets like Settings and Installed do.
    private final class Page: ObservableObject { @Published var mode: AppleAccountSheetMode? }
    private struct PageView: View {
        @ObservedObject var page: Page
        let model: HelperViewModel
        var body: some View { Color.clear.sheet(item: $page.mode) { AppleAccountSheet(model: model, mode: $0) } }
    }

    /// The title of the sheet can be the same words.
    private func buttons(_ label: String, on screen: ScreenReader) -> Int {
        screen.texts().filter { $0 == label }.count - screen.texts(withButtons: false).filter { $0 == label }.count
    }

    private func close(_ page: Page, _ screen: ScreenReader) async throws {
        try await screen.settle()
        try screen.press("Done")
        try await eventually("the sheet is closed") { page.mode == nil && !screen.texts().contains("Done") }
        try await Task.sleep(nanoseconds: 300_000_000)
    }

    private let refusal = "Apple refused the saved password."
    private enum End: CaseIterable { case code, signedIn, refused }
    private func answer(_ call: String, with end: End) async {
        switch end {
        case .code: await computer.answer(call, .data(challenge()))
        case .signedIn: await computer.answer(call, .data(account("active", at: "2027-01-01T11:00:00.000Z")))
        case .refused: await computer.answer(call, .over(refusal, code: "APPLE_AUTH_INVALID_CREDENTIALS"))
        }
    }

    private func check(_ end: End, _ page: Page, _ screen: ScreenReader, _ model: HelperViewModel) async throws {
        let wanted = [End.code: "Submit Code", .signedIn: "Signed in to Apple", .refused: refusal][end]!
        try await eventually("it says \(wanted)") { screen.texts().contains(wanted) }
        try await screen.settle(1)
        XCTAssertNotNil(page.mode, "\(end): nobody pressed in this sheet, so it stays")
        XCTAssertEqual(screen.texts().filter { $0 == wanted }.count, 1, "\(end): \(screen.texts())")
        XCTAssertFalse(screen.texts().contains { $0.contains(waitingWords) }, "\(end): \(screen.texts())")
        if end == .signedIn { XCTAssertEqual(buttons("Sign In Again", on: screen), 0, "\(screen.texts())") }
        XCTAssertTrue(model.appleErrands.isEmpty)
    }

    func testClosingTheSheetEndsNothingAndOpeningItAgainStartsNothing() async throws {
        let call = "POST apple/accounts/one/reauth"
        for (round, end) in End.allCases.enumerated() {
            await computer.answer("GET accounts", .data("[\(account("unauthenticated", needs: #""sign-in""#, because: "x"))]"))
            await answer(call, with: end)
            await computer.hold(call)
            let model = pairedModel(computer), page = Page()
            defer { model.clearPairing() }
            await model.refreshAll()
            let screen = try ScreenReader(PageView(page: page, model: model))
            defer { screen.close() }
            page.mode = .signIn(to: try XCTUnwrap(model.accounts.first))
            try await eventually("it is on its way") { await self.computer.count(call) == round + 1 }
            try await close(page, screen)
            XCTAssertNil(model.errorMessage, "\(end): closing it is no answer")
            XCTAssertNil(model.appleSignInProblem(for: "one@example.com"))
            XCTAssertEqual(model.goingOn(with: "one@example.com"), .signsIn)

            page.mode = .signIn(to: try XCTUnwrap(model.accounts.first))
            try await eventually("it says what is going on") { screen.texts().contains { $0.contains(waitingWords) } }
            try await screen.settle(1)
            // The list is read before the sign-in counts as done.
            if end == .signedIn { await computer.answer("GET accounts", .data("[\(account("active", at: "2027-01-01T11:00:00.000Z"))]")) }
            await computer.release(call)
            try await check(end, page, screen, model)
            let sent = [await computer.count(call), await computer.count("POST apple/accounts/one/code-request")]
            XCTAssertEqual(sent, [round + 1, 0], "\(end): one press, one request")
        }
    }

    func testTheSameForTheFormOfANewAccount() async throws {
        let call = "POST apple/signin"
        for (round, end) in End.allCases.enumerated() {
            await computer.answer("GET accounts", .data("[]"))
            await answer(call, with: end)
            await computer.hold(call)
            let model = pairedModel(computer), page = Page()
            defer { model.clearPairing() }
            await model.refreshAll()
            let screen = try ScreenReader(PageView(page: page, model: model))
            defer { screen.close() }
            let press = Task { await typed(model) }
            try await eventually("it is on its way") { await self.computer.count(call) == round + 1 }
            page.mode = .add
            try await eventually("it says what is going on, and for whom") { screen.texts().contains { $0.contains(waitingWords) } && screen.texts().contains("One@example.com") }
            XCTAssertFalse(screen.isEnabled("Apple Account"), "nobody types what its end would take away")
            if end == .signedIn { await computer.answer("GET accounts", .data("[\(account("active", at: "2027-01-01T11:00:00.000Z"))]")) }
            await computer.release(call)
            await press.value
            try await check(end, page, screen, model)
            let sent = await computer.count(call)
            XCTAssertEqual(sent, round + 1)
        }
    }

    func testOpeningACodeBelongsToTheAppAsWell() async throws {
        let opens = "POST apple/accounts/one/code-request"
        await computer.answer("GET accounts", .data("[\(account("requires_2fa", needs: #""code""#))]"))
        await computer.answer(opens, .data(challenge()))
        await computer.hold(opens)
        let model = pairedModel(computer), page = Page()
        defer { model.clearPairing() }
        await model.refreshAll()
        let screen = try ScreenReader(PageView(page: page, model: model))
        defer { screen.close() }
        page.mode = .signIn(to: try XCTUnwrap(model.accounts.first))
        try await eventually("it is on its way") { await self.computer.count(opens) == 1 }
        try await close(page, screen)
        XCTAssertNil(model.errorMessage)
        page.mode = .signIn(to: try XCTUnwrap(model.accounts.first))
        try await eventually("it is open again") { screen.texts().contains { $0.contains("Asking your computer") } }
        try await screen.settle(1)
        await computer.release(opens)
        try await eventually("the code can be entered") { screen.texts().contains("Submit Code") }
        let asked = await computer.count(opens)
        XCTAssertEqual(asked, 1)

        // And while somebody signs in, a list from before can still offer the code.
        try await close(page, screen)
        model.appleCodes = []
        let call = "POST apple/accounts/one/reauth"
        await computer.hold(call)
        let press = Task { await saved(model) }
        try await eventually("it is on its way") { await self.computer.count(call) == 1 }
        page.mode = .reauth(accountId: "one", opensCode: true)
        try await eventually("it says what is going on") { screen.texts().contains { $0.contains(waitingWords) } }
        try await screen.settle(1)
        let all = [await computer.count(opens), await computer.count(call)]
        XCTAssertEqual(all, [1, 1])
        await computer.release(call)
        await press.value
    }

    /// Pressed in one sheet, and by the time it ends another one is open, for somebody else.
    func testTheEndOfASignInLeavesASheetAloneThatWasOpenedSince() async throws {
        let call = "POST apple/accounts/one/reauth"
        await computer.answer("GET accounts", .data("[\(account("unauthenticated", needs: #""sign-in""#, because: "x"))]"))
        await answer(call, with: .refused)
        let model = pairedModel(computer), page = Page()
        defer { model.clearPairing() }
        await model.refreshAll()
        let screen = try ScreenReader(PageView(page: page, model: model))
        defer { screen.close() }
        page.mode = .signIn(to: try XCTUnwrap(model.accounts.first))
        try await eventually("it was refused") { screen.texts().contains(refusal) }
        await answer(call, with: .signedIn)
        await computer.hold(call)
        try screen.press("Sign In Again")
        try await eventually("it is on its way") { await self.computer.count(call) == 2 }
        try await close(page, screen)

        page.mode = .add
        try await eventually("the form is there") { screen.texts().contains("Add Apple Account") }
        try await screen.settle()
        XCTAssertFalse(screen.texts().contains { $0.contains(waitingWords) }, "that is about another account: \(screen.texts())")
        await computer.answer("GET accounts", .data("[\(account("active", at: "2027-01-01T11:00:00.000Z"))]"))
        await computer.release(call)
        try await eventually("it is signed in") { model.toastMessage?.hasPrefix("Signed in to Apple") == true && model.appleErrands.isEmpty }
        try await screen.settle(1.5)
        XCTAssertNotNil(page.mode)
        XCTAssertTrue(screen.texts().contains("Add Apple Account"), "\(screen.texts())")
        XCTAssertFalse(screen.texts().contains { $0.contains(waitingWords) }, "\(screen.texts())")
        XCTAssertFalse(screen.texts().contains("one@example.com"), "its fields stay as they are: \(screen.texts())")
        XCTAssertFalse(screen.texts().contains("Signed in to Apple"), "\(screen.texts())")
    }

    /// The sheet somebody pressed in closes when that has ended well.
    func testTheSheetOfThePressClosesItself() async throws {
        await computer.answer("GET accounts", .data("[\(account("unauthenticated", needs: #""sign-in""#, because: "x"))]"), .data("[\(account("active", at: "2027-01-01T11:00:00.000Z"))]"))
        await answer("POST apple/accounts/one/reauth", with: .signedIn)
        let model = pairedModel(computer), page = Page()
        defer { model.clearPairing() }
        await model.refreshAll()
        let screen = try ScreenReader(PageView(page: page, model: model))
        defer { screen.close() }
        page.mode = .signIn(to: try XCTUnwrap(model.accounts.first))
        try await eventually("it has closed") { page.mode == nil }
        XCTAssertEqual(model.toastMessage?.hasPrefix("Signed in to Apple"), true)
    }

    // MARK: - A lock

    /// Apple has locked it since this list was read. To sign in again does not help then.
    func testAfterALockTheAccountSaysWhatHelpsAndNotThatTheCodeIsOver() async throws {
        let locked = account("locked", needs: #""unlock""#, because: "Apple has locked it.")
        let helps = RenewalStop.unlock.instruction
        await computer.answer("GET accounts", .data("[\(account("requires_2fa", needs: #""code""#))]"), .data("[\(locked)]"))
        await computer.answer("POST apple/accounts/one/code-request", .data("null"))
        let model = pairedModel(computer), page = Page()
        defer { model.clearPairing() }
        await model.refreshAll()
        let screen = try ScreenReader(PageView(page: page, model: model))
        defer { screen.close() }
        page.mode = .signIn(to: try XCTUnwrap(model.accounts.first))
        try await eventually("it says what helps") { screen.texts().contains(helps) }
        try await screen.settle(1)
        XCTAssertNotNil(page.mode)
        XCTAssertFalse(screen.texts().contains { $0.contains("Sign In") }, "\(screen.texts())")
        XCTAssertFalse(screen.texts().contains(HelperViewModel.appleCodeIsOver), "\(screen.texts())")
        XCTAssertNil(model.errorMessage)

        // And when the phone still had the code: the field goes, and the sheet stays and says it.
        try await close(page, screen)
        await computer.answer("GET accounts", .data("[\(account("requires_2fa", needs: #""code""#))]"), .data("[\(locked)]"))
        await model.refreshAll()
        await computer.answer("GET accounts", .data("[\(locked)]"))
        await computer.hold("GET accounts")
        model.openAppleCode(try pending(challenge(), model))
        page.mode = .reauth(accountId: "one", opensCode: true)
        try await eventually("the code is gone") { model.appleCodes.isEmpty }
        try await screen.settle(1)
        XCTAssertNotNil(page.mode, "the account is not read yet")
        await computer.release("GET accounts")
        try await eventually("it says what helps") { screen.texts().contains(helps) }
        XCTAssertNotNil(page.mode)

    }

    /// The phone finds out by itself that a code is over, and its list is from before the lock.
    func testALockThatComesWhileTheCodeIsOpenIsSaidInEverySheet() async throws {
        let waits = account("requires_2fa", needs: #""code""#)
        for (what, mode) in [("with the saved password", AppleAccountSheetMode.reauth(accountId: "one", opensCode: true)), ("with a typed one", .form(try decoded(AccountDTO.self, waits)))] {
            await computer.answer("GET accounts", .data("[\(waits)]"))
            await computer.answer("POST apple/accounts/one/code-request", .data(challenge()))
            let model = pairedModel(computer), page = Page()
            defer { model.clearPairing() }
            await model.refreshAll()
            model.openAppleCode(try pending(challenge(), model))
            let screen = try ScreenReader(PageView(page: page, model: model))
            defer { screen.close() }
            page.mode = mode
            try await eventually("the code can be entered") { screen.texts().contains("Submit Code") }
            try await screen.settle(1)
            await computer.answer("GET accounts", .data("[\(account("locked", needs: #""unlock""#, because: "Apple has locked it."))]"))
            await computer.answer("GET apple/code-requests/request", .data(#"{"request":null,"isSignedIn":false}"#))
            await model.checkAppleCode(for: "one@example.com")
            try await screen.settle(1)
            XCTAssertNotNil(page.mode, what)
            XCTAssertEqual(screen.texts().filter { $0 == RenewalStop.unlock.instruction }.count, 1, "\(what): \(screen.texts())")
            XCTAssertFalse(screen.texts().contains { $0.contains("Sign In") }, "\(what): \(screen.texts())")
            XCTAssertFalse(screen.texts().contains(HelperViewModel.appleCodeIsOver), what)
        }
    }

    // MARK: - One account does not hold up another

    private func saved(_ id: String, _ status: String, needs: String, because why: String = "x") -> String {
        #"{"id":"\#(id)","appleId":"\#(id)@example.com","teamId":"T","teamName":"Team","accountType":"free","status":"\#(status)","needs":"\#(needs)","waitsBecause":"\#(why)"}"#
    }

    private enum Looks: CaseIterable { case saved, form, add, settings, pairAgain }
    private let asking = "Asking your computer for the code…"

    /// Who looks, whose account it is, and what goes on with it. Only its own sheet and its own card say so.
    func testEveryScreenShowsOnlyWhatGoesOnWithItsOwnAccount() async throws {
        await computer.answer("GET accounts", .data("[\(saved("one", "unauthenticated", needs: "sign-in")),\(saved("two", "unauthenticated", needs: "sign-in"))]"))
        await computer.answer("POST apple/accounts/one/reauth", .over(refusal, code: "APPLE_AUTH_INVALID_CREDENTIALS"))
        let says: [AppleErrand.Kind: String] = [.signsIn: waitingWords, .opensCode: asking, .checksCode: "Checking…", .sendsCode: "Sending…"]
        for owner in ["one@example.com", "two@example.com"] {
            for (kind, words) in says {
                for looks in Looks.allCases {
                    let cell = "\(looks) looks, \(owner) \(kind)"
                    let model = pairedModel(computer)
                    defer { model.clearPairing() }
                    await model.refreshAll()
                    let asked = await computer.count("POST apple/accounts/one/reauth")
                    if kind == .checksCode || kind == .sendsCode {
                        model.openAppleCode(PendingAppleAuthContext(mode: .reauth, appleId: owner, password: "", accountId: String(owner.prefix(3)), pairing: model.currentPairingIdentity()).updated(with: try decoded(HelperAppleAuthPayloadDTO.self, challenge())))
                    }
                    model.appleErrands = [owner: AppleErrand(kind, for: owner)]
                    XCTAssertFalse(model.isLoading, cell)
                    let isOwn = owner == "one@example.com", one = try XCTUnwrap(model.accounts.first)
                    let screen: ScreenReader
                    switch looks {
                    case .saved: screen = try ScreenReader(AppleAccountSheet(model: model, mode: .reauth(accountId: "one", opensCode: false), code: "123456"))
                    case .form: screen = try ScreenReader(AppleAccountSheet(model: model, mode: .form(one), password: "secret", code: "123456"))
                    case .add: screen = try ScreenReader(AppleAccountSheet(model: model, mode: .add, typed: "new@example.com", password: "secret"))
                    case .settings: screen = try ScreenReader(SettingsTab(model: model, permissions: .shared))
                    case .pairAgain:
                        model.pairingCode = "123456"
                        screen = try ScreenReader(PairingSheet(model: model))
                    }
                    defer { screen.close() }
                    try await screen.settle(0.4)
                    let texts = screen.texts(), isSaid = texts.contains { $0.contains(words) }
                    switch looks {
                    case .saved, .form:
                        XCTAssertEqual(isSaid, isOwn, "\(cell): \(texts)")
                        XCTAssertEqual(says.values.filter { any in texts.contains { $0.contains(any) } }.count, isOwn ? 1 : 0, "\(cell): \(texts)")
                        if isOwn {
                            for button in ["Sign In", "Sign In Again", "Submit Code", "Send a New Code"] { XCTAssertFalse(screen.canPress(button), "\(cell): \(button)") }
                        } else {
                            XCTAssertTrue(screen.canPress(looks == .form ? "Sign In" : "Sign In Again"), "\(cell): \(texts)")
                        }
                        let now = await computer.count("POST apple/accounts/one/reauth")
                        XCTAssertEqual(now - asked, looks == .saved && !isOwn ? 1 : 0, "\(cell): only a sheet whose account is free asks by itself")
                    case .add:
                        XCTAssertFalse(isSaid, "\(cell): \(texts)")
                        XCTAssertTrue(screen.canPress("Sign In"), "\(cell): \(texts)")
                    case .settings:
                        let label = try XCTUnwrap([.signsIn: "Signing In…", .opensCode: "Asking…", .checksCode: "Checking…", .sendsCode: "Sending…"][kind])
                        XCTAssertTrue(texts.contains(label), "\(cell): \(texts)")
                        XCTAssertEqual(screen.enabled("Remove"), 1, "\(cell): the other one can be removed")
                        XCTAssertTrue(screen.canPress("Load Everything Again"), cell)
                    case .pairAgain:
                        XCTAssertTrue(screen.canPress("Pair"), "\(cell): \(texts)")
                    }
                }
            }
        }
    }

    func testTwoAccountsAtWorkEachShowTheirOwn() async throws {
        await computer.answer("GET accounts", .data("[\(saved("one", "unauthenticated", needs: "sign-in")),\(saved("two", "requires_2fa", needs: "code"))]"))
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await model.refreshAll()
        model.openAppleCode(PendingAppleAuthContext(mode: .reauth, appleId: "two@example.com", password: "", accountId: "two", pairing: model.currentPairingIdentity()).updated(with: try decoded(HelperAppleAuthPayloadDTO.self, challenge())))
        for (id, kind) in [("one", .signsIn), ("two", .sendsCode)] as [(String, AppleErrand.Kind)] { model.appleErrands["\(id)@example.com"] = AppleErrand(kind, for: "\(id)@example.com") }
        for (id, own, others) in [("one", waitingWords, "Sending…"), ("two", "Sending…", waitingWords)] {
            let sheet = try ScreenReader(AppleAccountSheet(model: model, mode: .reauth(accountId: id, opensCode: false)))
            defer { sheet.close() }
            try await sheet.settle()
            XCTAssertTrue(sheet.texts().contains { $0.contains(own) }, "\(id): \(sheet.texts())")
            XCTAssertFalse(sheet.texts().contains { $0.contains(others) }, "\(id): \(sheet.texts())")
        }
        let settings = try ScreenReader(SettingsTab(model: model, permissions: .shared))
        defer { settings.close() }
        try await settings.settle()
        XCTAssertTrue(Set(["Signing In…", "Sending…"]).isSubset(of: settings.texts()), "\(settings.texts())")
        XCTAssertEqual(settings.enabled("Remove"), 0)
        XCTAssertEqual(model.appleErrands.count, 2)
    }

    /// Whoever installs or pairs has nothing to do with it, so nothing there changes or is off meanwhile.
    func testASignInChangesNothingOnTheOtherScreens() async throws {
        await computer.answer("GET accounts", .data("[\(account("active")),\(saved("two", "unauthenticated", needs: "sign-in"))]"))
        let screens: [(String, @MainActor (HelperViewModel) -> AnyView)] = [
            ("Today", { AnyView(TodayTab(model: $0, onNavigate: { _ in })) }),
            ("Apps", { AnyView(InstalledTab(model: $0)) }),
            ("Sources", { AnyView(SourcesTab(model: $0)) }),
            ("The install sheet", { AnyView(InstallConsoleSheet(model: $0)) }),
        ]
        for (name, screen) in screens {
            let model = pairedModel(computer)
            defer { model.clearPairing() }
            await model.refreshAll()
            let page = try ScreenReader(screen(model))
            defer { page.close() }
            try await page.settle(1)
            let before = page.everything()
            XCTAssertFalse(before.isEmpty, name)
            for kind in [.signsIn, .opensCode, .checksCode, .sendsCode] as [AppleErrand.Kind] {
                model.appleErrands = ["two@example.com": AppleErrand(kind, for: "two@example.com")]
                try await page.settle(0.3)
                XCTAssertEqual(page.everything(), before, "\(name), \(kind)")
            }
        }
    }

    /// Nobody is told to add an account that is being added.
    func testAnInstallWaitsForTheFirstAccount() async throws {
        await computer.answer("GET accounts", .data("[]"))
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await model.refreshAll()
        let wait = "Wait until your Apple Account is signed in"
        for (kind, says) in [(.signsIn, wait), (.checksCode, wait), (.sendsCode, "Enter the code from Apple in Settings first"), (nil, "Enter the code from Apple in Settings first")] as [(AppleErrand.Kind?, String)] {
            if kind != .signsIn { model.openAppleCode(try pending(challenge(), model)) }
            model.appleErrands = kind.map { ["one@example.com": AppleErrand($0, for: "one@example.com")] } ?? [:]
            XCTAssertEqual(model.installReadinessMessage, says)
        }
        model.appleCodes = []
        XCTAssertEqual(model.installReadinessMessage, "Add an Apple Account in Settings first")
    }

    /// The other one still signs in, which can take minutes, and this one ends in each way there is.
    func testAnAccountEndsWhileAnotherOneStillSignsIn() async throws {
        let other = "POST apple/accounts/two/reauth", call = "POST apple/accounts/one/reauth"
        let two = saved("two", "unauthenticated", needs: "sign-in")
        let free = "[\(saved("one", "unauthenticated", needs: "sign-in")),\(two)]"
        await computer.hold(other)
        for (what, answer, after, wanted) in [
            ("refused", .over(refusal, code: "APPLE_AUTH_INVALID_CREDENTIALS"), free, refusal),
            ("locked", .over("Apple has locked this Apple Account.", code: "APPLE_AUTH_ACCOUNT_LOCKED"), "[\(saved("one", "locked", needs: "unlock")),\(two)]", RenewalStop.unlock.instruction),
            ("signed in", .data(account("active", at: "2027-01-01T11:00:00.000Z")), "[\(account("active", at: "2027-01-01T11:00:00.000Z")),\(two)]", nil),
        ] as [(String, StandInComputer.Answer, String, String?)] {
            await computer.answer("GET accounts", .data(free))
            await computer.answer(call, answer)
            let model = pairedModel(computer), page = Page()
            defer { model.clearPairing() }
            await model.refreshAll()
            let waits = Task { await model.reauthenticateAppleAccount(accountId: "two") }
            try await eventually("the other one signs in") { model.goingOn(with: "two@example.com") == .signsIn }
            await computer.answer("GET accounts", .data(after))
            let screen = try ScreenReader(PageView(page: page, model: model))
            defer { screen.close() }
            page.mode = .signIn(to: try XCTUnwrap(model.accounts.first))
            if let wanted {
                try await eventually("\(what): it says so") { screen.texts().contains(wanted) }
                try await screen.settle(1)
                XCTAssertEqual(screen.texts().filter { $0 == wanted }.count, 1, "\(what): \(screen.texts())")
                XCTAssertFalse(screen.texts().contains { $0.contains(asking) || $0.contains(waitingWords) }, "\(what): \(screen.texts())")
                XCTAssertEqual(screen.canPress("Sign In Again"), what == "refused", what)
            } else {
                try await eventually("\(what): the sheet closes") { page.mode == nil }
            }
            XCTAssertEqual(model.goingOn(with: "two@example.com"), .signsIn, what)
            model.clearPairing()
            waits.cancel()
        }
        await computer.release(other)
    }

    func testAClosedCodeIsOpenedAgainWithWhatGoesOnWithIt() async throws {
        let opens = "POST apple/accounts/one/code-request"
        await computer.answer("GET accounts", .data("[\(account("requires_2fa", needs: #""code""#))]"))
        await computer.answer(opens, .data(challenge()))
        for (press, call, label) in [(submits, "POST apple/accounts/one/reauth/2fa", "Checking…"), (asks, "POST apple/2fa/resend", "Sending…"), (asksForSMS, "POST apple/2fa/sms", "Sending…")] {
            await computer.answer(call, .over("That code was wrong.", code: "APPLE_2FA_INVALID_CODE"))
            await computer.hold(call)
            let model = pairedModel(computer), page = Page()
            defer { model.clearPairing() }
            await model.refreshAll()
            let screen = try ScreenReader(PageView(page: page, model: model))
            defer { screen.close() }
            page.mode = .signIn(to: try XCTUnwrap(model.accounts.first))
            try await eventually("the code can be entered") { screen.canPress("Send a New Code") }
            let first = Task { await press(model) }
            try await eventually("it is on its way") { await self.computer.count(call) == 1 }
            let asked = await computer.count(opens)
            try await close(page, screen)
            page.mode = .signIn(to: try XCTUnwrap(model.accounts.first), pending: model.appleCodes.first)
            try await eventually("it says what goes on") { screen.texts().contains(label) }
            try await screen.settle(1)
            XCTAssertTrue(screen.texts().contains(label), "\(screen.texts())")
            XCTAssertFalse(screen.canPress("Send a New Code"), label)
            for again in [submits, asks, asksForSMS, saved] { await again(model) }
            var sent = [await computer.count(call), await computer.count(opens) - asked, await computer.count("POST apple/accounts/one/reauth")]
            XCTAssertEqual(sent, [1, 0, 0], "\(call): one press, one request")
            await computer.release(call)
            await first.value
            XCTAssertTrue(model.appleErrands.isEmpty)
            sent = [await computer.count(call)]
            XCTAssertEqual(sent, [1])
            await computer.forget(call)
        }
    }

    /// The same code is opened once more, for example from the card. What the phone says about it stays.
    func testTheSameCodeIsBroughtUpToDateWhereItIs() async throws {
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        var code = try pending(challenge(), model)
        code.news = "Apple sent another code. Enter that one."
        model.openAppleCode(code)
        model.openAppleCode(try pending(challenge(problem: #""Apple did not send it.""#), model))
        XCTAssertEqual(model.appleCodes.first?.news, code.news)
        XCTAssertEqual(model.appleCodes.first?.codeProblem, "Apple did not send it.")
        model.openAppleCode(try pending(challenge(2), model))
        XCTAssertEqual(model.appleCodes.map(\.codesSent), [2])
        XCTAssertEqual(model.appleCodes.first?.news, "Apple sent a new code.")
        XCTAssertEqual(model.appleCodes.first?.password, "secret")
        // An answer from before the last code comes late.
        model.openAppleCode(try pending(challenge(1, problem: #""Old.""#), model))
        XCTAssertEqual(model.appleCodes.map(\.codesSent), [2])
        XCTAssertNil(model.appleCodes.first?.codeProblem)
        XCTAssertEqual(model.appleCodes.first?.updated(with: try decoded(HelperAppleAuthPayloadDTO.self, challenge(1))).codesSent, 2)
    }

    func testTwoPressesAtOnceAreOneSignIn() async throws {
        await computer.answer("GET accounts", .data("[]"))
        await computer.answer("POST apple/signin", .data(challenge()))
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await model.refreshAll()
        let presses = [Task { await typed(model) }, Task { await typed(model) }]
        for press in presses { await press.value }
        let sent = await computer.count("POST apple/signin")
        XCTAssertEqual(sent, 1)
    }

    /// Its sign-in would come back with an answer about an account that is gone.
    func testAnAccountIsNotRemovedWhileItSignsIn() async throws {
        let call = "POST apple/accounts/one/reauth", removes = "DELETE apple/accounts/one"
        await computer.answer("GET accounts", .data("[\(account("active"))]"))
        await answer(call, with: .refused)
        await computer.hold(call)
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await model.refreshAll()
        let press = Task { await saved(model) }
        try await eventually("it is on its way") { await self.computer.count(call) == 1 }
        await model.deleteAppleAccount("one")
        var removed = await computer.count(removes)
        XCTAssertEqual(removed, 0)
        // Nor does a press for a code that is gone say anything meanwhile.
        await model.submitAppleCode("123456", for: "one@example.com")
        XCTAssertNil(model.appleSignInProblem(for: "one@example.com"))
        XCTAssertEqual(model.goingOn(with: "one@example.com"), .signsIn)
        // To install with it is another matter. The computer waits for the same sign-in.
        XCTAssertEqual(model.primaryActiveSigningAccount?.id, "one")
        XCTAssertFalse(model.isLoading)
        await computer.release(call)
        await press.value
        await model.deleteAppleAccount("one")
        removed = await computer.count(removes)
        XCTAssertEqual(removed, 1)
    }

    /// A sheet that has just opened asks by itself. Its first picture shows that already, and no button for it.
    func testASheetThatOpensShowsNoButtonForAMoment() async throws {
        await computer.answer("GET accounts", .data("[\(account("requires_2fa", needs: #""code""#))]"))
        for call in ["POST apple/accounts/one/reauth", "POST apple/accounts/one/code-request"] { await computer.hold(call) }
        for (opensCode, words) in [(false, waitingWords), (true, asking)] {
            let model = pairedModel(computer)
            defer { model.clearPairing() }
            await model.refreshAll()
            let screen = try ScreenReader(AppleAccountSheet(model: model, mode: .reauth(accountId: "one", opensCode: opensCode)))
            defer { screen.close() }
            screen.layOut()
            XCTAssertEqual(buttons("Sign In Again", on: screen), 0, "\(screen.texts())")
            XCTAssertTrue(screen.texts().contains { $0.contains(words) }, "\(screen.texts())")
        }
    }

    // MARK: - A lock and a message

    /// Without live updates only the answer to the press tells of the lock.
    func testALockAfterATypedPasswordTurnsTheFormIntoWhatToDo() async throws {
        let known = account("session_expired", needs: #""password""#, because: "Apple refused the saved password.")
        for (code, status, because, says) in [
            ("APPLE_AUTH_ACCOUNT_LOCKED", "locked", "Apple has locked it.", RenewalStop.unlock.instruction),
            // Nobody knows whether there is one, and its owner has to do the same.
            ("APPLE_END_UNKNOWN", "unauthenticated", "Look at iforgot.apple.com first.", "Look at iforgot.apple.com first. Then go on at your computer."),
        ] {
            await computer.answer("GET accounts", .data("[\(known)]"))
            await computer.answer("POST apple/signin", .over("The refusal says it in other words, with iforgot.apple.com.", code: code))
            let model = pairedModel(computer)
            defer { model.clearPairing() }
            await model.refreshAll()
            let screen = try ScreenReader(AppleAccountSheet(model: model, mode: .form(try XCTUnwrap(model.accounts.first))))
            defer { screen.close() }
            try await screen.settle()
            await computer.answer("GET accounts", .data("[\(account(status, needs: #""unlock""#, because: because))]"))
            await typed(model)
            try await screen.settle(1)
            XCTAssertEqual(screen.texts().filter { $0.contains("iforgot.apple.com") }, [says], "\(code): once, and in one way")
            XCTAssertFalse(screen.texts().contains { $0.contains("Sign In") }, "\(code): \(screen.texts())")
        }
    }

    func testALockedAccountLosesNoOtherMessage() async throws {
        await computer.answer("GET accounts", .data("[\(account("locked", needs: #""unlock""#, because: "Apple has locked it."))]"))
        let another = "SideLink could not check how things are on your computer. Nothing was changed."
        for problem in [nil, RenewalStop.unlock.instruction, another] as [String?] {
            let model = pairedModel(computer)
            defer { model.clearPairing() }
            await model.refreshAll()
            model.appleSignInProblems = problem.map { ["one@example.com": $0] } ?? [:]
            let screen = try ScreenReader(AppleAccountSheet(model: model, mode: .form(try XCTUnwrap(model.accounts.first))))
            defer { screen.close() }
            try await screen.settle()
            XCTAssertEqual(screen.texts().filter { $0 == RenewalStop.unlock.instruction }.count, 1, "\(screen.texts())")
            XCTAssertEqual(screen.texts().filter { $0 == another }.count, problem == another ? 1 : 0, "\(screen.texts())")
        }
    }

    // MARK: - How a code ends

    private let submits: Press = { await $0.submitAppleCode("123456", for: "one@example.com") }
    private let asks: Press = { await $0.requestNewAppleCode(for: "one@example.com") }
    private let asksForSMS: Press = { await $0.requestNewAppleCode(for: "one@example.com", phoneId: 1) }
    private let itsState = "GET apple/code-requests/request"
    private let isLocked = #"{"id":"one","appleId":"one@example.com","teamId":"T","teamName":"Team","accountType":"free","status":"locked"}"#
    /// From a computer that has no name for its requests and gives no reasons.
    private let oldChallenge = #"{"requires2FA":true,"authType":"trustedDeviceSecondaryAuth","trustedPhoneNumbers":[]}"#

    /// A sheet whose code goes without a word closes as after a sign-in. So this must not happen while the accounts are read.
    func testARefusalThatEndsTheCodeStaysInItsSheet() async throws {
        let over = "Apple did not accept the code. Sign in again."
        for (press, call) in [(submits, "POST apple/accounts/one/reauth/2fa"), (asks, "POST apple/2fa/resend"), (asksForSMS, "POST apple/2fa/sms")] {
            for (after, says) in [(account("unauthenticated", needs: #""sign-in""#, because: "x"), over), (isLocked, RenewalStop.unlock.instruction)] {
                await computer.answer("GET accounts", .data("[\(account("requires_2fa", needs: #""code""#))]"))
                await computer.answer("POST apple/accounts/one/code-request", .data(challenge()))
                await computer.answer(itsState, .refusal(400, "x"))
                await computer.answer(call, .over(over, code: "APPLE_2FA_FAILED"))
                let model = pairedModel(computer), page = Page()
                defer { model.clearPairing() }
                await model.refreshAll()
                let screen = try ScreenReader(PageView(page: page, model: model))
                defer { screen.close() }
                page.mode = .signIn(to: try XCTUnwrap(model.accounts.first))
                try await eventually("the code can be entered") { screen.canPress("Send a New Code") }
                let reads = await computer.count("GET accounts")
                await computer.hold("GET accounts")
                let first = Task { await press(model) }
                try await eventually("it reads the accounts") { await self.computer.count("GET accounts") > reads }
                try await screen.settle(0.8)
                XCTAssertNotNil(page.mode, "\(call): nobody has said yet how it ended")
                await computer.answer("GET accounts", .data("[\(after)]"))
                await computer.release("GET accounts")
                await first.value
                try await screen.settle(1)
                XCTAssertNotNil(page.mode, call)
                XCTAssertEqual(screen.texts().filter { $0 == over || $0 == RenewalStop.unlock.instruction }, [says], "\(call): \(screen.texts())")
                XCTAssertFalse(screen.texts().contains("Submit Code"), "\(screen.texts())")
                XCTAssertEqual(model.errorMessage, says)
            }
        }
    }

    /// Its list ends the code by itself, and says nothing about why.
    func testWhatAnOlderComputerRefusesIsSaidToo() async throws {
        let call = "POST apple/accounts/one/reauth/2fa", over = "Sign in again. This one is over."
        await computer.answer("POST apple/accounts/one/reauth", .data(oldChallenge))
        await computer.answer(call, .over(over))
        for (after, says) in [("unauthenticated", over), ("locked", RenewalStop.unlock.instruction), ("active", nil)] as [(String, String?)] {
            await computer.answer("GET accounts", .data("[\(StandInComputer.account("one", status: "requires_2fa"))]"))
            let model = pairedModel(computer)
            defer { model.clearPairing() }
            await model.refreshAll()
            await saved(model)
            XCTAssertNotNil(model.appleCode(for: "one@example.com"), after)
            await computer.answer("GET accounts", .data("[\(StandInComputer.account("one", status: after))]"))
            await submits(model)
            XCTAssertNil(model.appleCode(for: "one@example.com"), after)
            XCTAssertEqual(model.appleSignInProblem(for: "one@example.com"), says, after)
            XCTAssertEqual(model.errorMessage, says, after)
            XCTAssertEqual(model.toastMessage, after == "active" ? "Signed in to Apple" : nil, after)
        }
    }

    func testALockIsSaidAlsoWhenTheAccountsCannotBeRead() async throws {
        let lock = "Apple has locked this Apple Account. Unlock it at iforgot.apple.com."
        for code in ["APPLE_AUTH_ACCOUNT_LOCKED", "APPLE_END_UNKNOWN"] {
            await computer.answer("GET accounts", .data("[\(account("session_expired", needs: #""password""#, because: "Apple refused the saved password."))]"))
            await computer.answer("POST apple/signin", .over(lock, code: code))
            let model = pairedModel(computer)
            defer { model.clearPairing() }
            await model.refreshAll()
            let screen = try ScreenReader(AppleAccountSheet(model: model, mode: .form(try XCTUnwrap(model.accounts.first))))
            defer { screen.close() }
            await computer.answer("GET accounts", .refusal(400, "x"))
            await typed(model)
            try await screen.settle(1)
            XCTAssertEqual(screen.texts().filter { $0 == lock }.count, 1, "\(code): \(screen.texts())")
            XCTAssertEqual(model.errorMessage, lock, code)
            // And when they can, nobody reads about the same lock in other words.
            await computer.answer("GET accounts", .data("[\(isLocked)]"))
            await model.refreshAllSilently()
            try await screen.settle(1)
            XCTAssertEqual(screen.texts().filter { $0.contains("iforgot.apple.com") }, [RenewalStop.unlock.instruction], code)
            XCTAssertEqual(model.errorMessage, RenewalStop.unlock.instruction, code)
        }
    }

    /// Nothing may send people to a new sign-in when Apple has locked the account, in the sheet or behind it.
    func testNothingSaysToSignInAgainBesideALock() async throws {
        enum Way: CaseIterable { case aNewCodeAfterALockElsewhere, anOlderComputerThatWasSilent, aComputerThatWasAwayForLonger }
        let signsIn = "POST apple/accounts/one/reauth"
        for way in Way.allCases {
            let hasCode = way == .aNewCodeAfterALockElsewhere
            await computer.answer("GET accounts", .data("[\(hasCode ? account("requires_2fa", needs: #""code""#) : StandInComputer.account("one", status: "unauthenticated"))]"))
            await computer.answer("POST apple/accounts/one/code-request", .data(challenge()))
            await computer.answer(itsState, .data(#"{"request":null,"isSignedIn":false}"#))
            await computer.answer("POST apple/2fa/resend", .over(HelperViewModel.appleCodeIsOver, code: "APPLE_NO_SESSION"))
            await computer.answer(signsIn, .late)
            await computer.hold(signsIn)
            let model = pairedModel(computer), page = Page()
            defer { model.clearPairing() }
            await model.refreshAll()
            let screen = try ScreenReader(PageView(page: page, model: model))
            defer { screen.close() }
            page.mode = .signIn(to: try XCTUnwrap(model.accounts.first))
            if hasCode {
                try await eventually("the code can be entered") { screen.canPress("Send a New Code") }
                await computer.answer("GET accounts", .data("[\(isLocked)]"))
                await asks(model)
            } else {
                try await eventually("it is on its way") { model.goingOn(with: "one@example.com") == .signsIn }
                try await eventually("the computer has it") { await self.computer.count(signsIn) > 0 }
                await computer.answer("GET accounts", way == .anOlderComputerThatWasSilent ? .data("[\(isLocked)]") : .refusal(400, "x"))
                await computer.release(signsIn)
                try await eventually("it has ended") { model.appleErrands.isEmpty }
            }
            if way == .aComputerThatWasAwayForLonger {
                try await screen.settle()
                XCTAssertTrue(screen.texts().contains(HelperViewModel.noAnswerToSignIn), "\(screen.texts())")
                XCTAssertEqual(model.errorMessage, HelperViewModel.noAnswerToSignIn)
                await computer.answer("GET accounts", .data("[\(isLocked)]"))
                await model.refreshAllSilently()
            }
            try await screen.settle(1)
            XCTAssertNotNil(page.mode, "\(way)")
            XCTAssertEqual(screen.texts().filter { $0 == RenewalStop.unlock.instruction }.count, 1, "\(way): \(screen.texts())")
            for words in [HelperViewModel.noAnswerToSignIn, HelperViewModel.appleCodeIsOver] { XCTAssertFalse(screen.texts().contains(words), "\(way): \(screen.texts())") }
            XCTAssertEqual(model.errorMessage, RenewalStop.unlock.instruction, "\(way)")
            // It has heard of the lock, and has not only kept its own sentence back.
            if way == .anOlderComputerThatWasSilent { XCTAssertEqual(model.appleSignInProblems["one@example.com"], RenewalStop.unlock.instruction) }
            await computer.forget(signsIn)
        }
    }

    /// The message behind is about one account. A lock of another one says nothing about it.
    func testALockOfAnotherAccountTakesNoMessageAway() async throws {
        let one = StandInComputer.account("one", status: "unauthenticated")
        await computer.answer("GET accounts", .data("[\(one),\(StandInComputer.account("two"))]"))
        await computer.answer("POST apple/accounts/one/reauth", .late)
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await model.refreshAll()
        await saved(model)
        XCTAssertEqual(model.errorMessage, HelperViewModel.noAnswerToSignIn)
        await computer.answer("GET accounts", .data("[\(one),\(StandInComputer.account("two", status: "locked"))]"))
        await model.refreshAllSilently()
        XCTAssertEqual(model.errorMessage, HelperViewModel.noAnswerToSignIn)
    }

    // MARK: - A code that is open, asked for once more

    func testASheetDoesNotWaitLongForTheCodeThatIsOpen() async throws {
        for hasCode in [true, false] {
            let computer = StandInComputer()
            await computer.answer("GET accounts", .data("[\(account("requires_2fa", needs: #""code""#))]"))
            await computer.answer("POST apple/accounts/one/code-request", .data(challenge()))
            let model = pairedModel(computer, foregroundDeadline: 2), page = Page()
            defer { model.clearPairing() }
            await model.refreshAll()
            if hasCode { await model.reauthenticateAppleAccount(accountId: "one", onlyOpensCode: true) }
            await computer.stayUnresponsive()
            let screen = try ScreenReader(PageView(page: page, model: model))
            defer { screen.close() }
            page.mode = .signIn(to: try XCTUnwrap(model.accounts.first), pending: model.appleCodes.first)
            try await eventually("it says that it asks") { screen.texts().contains(asking) }
            XCTAssertEqual(screen.texts().contains("Submit Code"), hasCode, "\(screen.texts())")
            XCTAssertFalse(screen.canPress("Send a New Code"))
            let says = hasCode ? HelperViewModel.noAnswerToOpening : HelperViewModel.noAnswerToSignIn
            try await Task.sleep(nanoseconds: 2_500_000_000)
            try await screen.settle()
            XCTAssertEqual(screen.texts().filter { $0 == says }.count, 1, "\(screen.texts())")
            XCTAssertFalse(screen.texts().contains(asking), "\(screen.texts())")
            XCTAssertEqual(model.appleCodes.count, hasCode ? 1 : 0)
            XCTAssertTrue(screen.canPress(hasCode ? "Send a New Code" : "Sign In Again"), "\(screen.texts())")
            XCTAssertTrue(model.appleErrands.isEmpty)
        }
    }

    /// An older computer does not know the question, and answers it as if somebody had to log in to its website.
    func testTheOpenCodeOfAnOlderComputerStaysAsItIs() async throws {
        let opens = "POST apple/accounts/one/code-request"
        await computer.answer("GET accounts", .data("[\(StandInComputer.account("one", status: "requires_2fa"))]"))
        await computer.answer("POST apple/accounts/one/reauth", .data(oldChallenge))
        await computer.answer(opens, .refusal(401, "Authentication required"))
        let model = pairedModel(computer), page = Page()
        defer { model.clearPairing() }
        await model.refreshAll()
        let screen = try ScreenReader(PageView(page: page, model: model))
        defer { screen.close() }
        page.mode = .signIn(to: try XCTUnwrap(model.accounts.first))
        try await eventually("the code can be entered") { screen.canPress("Send a New Code") }
        try await close(page, screen)
        page.mode = .signIn(to: try XCTUnwrap(model.accounts.first), pending: model.appleCodes.first)
        try await eventually("the code can be entered again") { screen.texts().contains("Submit Code") }
        try await screen.settle(1)
        XCTAssertNotNil(model.currentPairingIdentity(), "the phone is still paired")
        XCTAssertTrue(screen.canPress("Send a New Code"), "\(screen.texts())")
        XCTAssertNil(model.appleSignInProblem(for: "one@example.com"))
        XCTAssertNil(model.errorMessage)
        let asked = [await computer.count(opens), await computer.count("POST apple/accounts/one/reauth")]
        XCTAssertEqual(asked, [0, 1])
    }

    /// In a form for the address of an account that is at work already, and in a sheet whose code has just gone.
    func testTheWaitingLineSaysWhatItWaitsFor() async throws {
        await computer.answer("GET accounts", .data("[\(account("requires_2fa", needs: #""code""#))]"))
        for (kind, words) in [(.signsIn, waitingWords), (.opensCode, asking), (.checksCode, "Checking the code…"), (.sendsCode, "Asking Apple for a new code…")] as [(AppleErrand.Kind, String)] {
            for mode in [.add, .reauth(accountId: "one", opensCode: true)] as [AppleAccountSheetMode] {
                let model = pairedModel(computer)
                defer { model.clearPairing() }
                await model.refreshAll()
                model.appleErrands = ["one@example.com": AppleErrand(kind, for: "one@example.com")]
                let screen = try ScreenReader(AppleAccountSheet(model: model, mode: mode, typed: mode.id == AppleAccountSheetMode.add.id ? "one@example.com" : nil))
                defer { screen.close() }
                try await screen.settle(0.4)
                XCTAssertEqual(screen.texts().filter { [waitingWords, asking, "Checking the code…", "Asking Apple for a new code…"].contains($0) }, [words], "\(mode)")
            }
        }
    }

    /// The form of a new account opens with its code. What goes on with it shows from the first picture on.
    func testAFormThatOpensWithACodeShowsWhatGoesOnWithIt() async throws {
        await computer.answer("GET accounts", .data("[]"))
        for (kind, label) in [(.checksCode, "Checking…"), (.sendsCode, "Sending…")] as [(AppleErrand.Kind, String)] {
            let model = pairedModel(computer)
            defer { model.clearPairing() }
            await model.refreshAll()
            model.openAppleCode(try pending(challenge(), model))
            model.appleErrands = ["one@example.com": AppleErrand(kind, for: "one@example.com")]
            let screen = try ScreenReader(AppleAccountSheet(model: model, mode: .add, code: "123456"))
            defer { screen.close() }
            screen.layOut()
            XCTAssertTrue(screen.texts().contains(label), "\(screen.texts())")
            XCTAssertFalse(screen.canPress("Submit Code") || screen.canPress("Send a New Code"), "\(screen.texts())")
        }
    }
}
