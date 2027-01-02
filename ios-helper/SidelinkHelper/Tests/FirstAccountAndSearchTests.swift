import SwiftUI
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
                model.open(PendingAppleAuthContext(mode: .signIn, appleId: "one@example.com", password: "secret", accountId: nil))
                await model.submitAppleCode("123456", for: "one@example.com")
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
            XCTAssertTrue(model.appleCodes.isEmpty, how)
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

    // MARK: - A code that is there

    private func waiting(needs: String = "code", status: String = "requires_2fa") -> String {
        #"{"id":"one","appleId":"one@example.com","teamId":"T","teamName":"Team","accountType":"free","status":"\#(status)","needs":"\#(needs)","waitsBecause":"x"}"#
    }

    func testOpeningACodeSendsNoPasswordAlsoWhenItIsOver() async throws {
        await computer.answer("GET accounts", .data("[\(waiting())]"), .data("[\(waiting(needs: "sign-in", status: "unauthenticated"))]"))
        await computer.answer("POST apple/accounts/one/code-request", .data(#"{"requires2FA":true,"authType":"secondaryAuth","trustedPhoneNumbers":[],"codeHint":"Look at your other devices."}"#), .data("null"))
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await model.refreshAll()
        await model.reauthenticateAppleAccount(accountId: "one", onlyOpensCode: true)
        XCTAssertEqual(model.appleCodes.first?.codeHint, "Look at your other devices.")

        // The computer says that the account waits for no code any more, so the field goes too.
        await model.refreshAll()
        XCTAssertTrue(model.appleCodes.isEmpty)
        await model.reauthenticateAppleAccount(accountId: "one", onlyOpensCode: true)
        XCTAssertTrue(model.appleCodes.isEmpty)
        XCTAssertEqual(model.errorMessage, "That code is no longer valid. Sign in again to get a new one.")
        let sent = await computer.count("POST apple/accounts/one/reauth")
        XCTAssertEqual(sent, 0)
    }

    func testAnOlderListEndsNoCodeThatWasJustAskedFor() async throws {
        await computer.answer("GET accounts", .data("[\(waiting(needs: "sign-in", status: "unauthenticated"))]"))
        await computer.answer("POST apple/accounts/one/reauth", .data(#"{"requires2FA":true,"authType":"secondaryAuth","trustedPhoneNumbers":[]}"#))
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await model.refreshAll()
        await model.reauthenticateAppleAccount(accountId: "one")
        await model.refreshAll()
        XCTAssertFalse(model.appleCodes.isEmpty)
    }

    // MARK: - A code that ends

    private let over = "That code is no longer valid. Sign in again to get a new one."

    private func challenge(msLeft: Int, id: String = "request", codesSent: Int = 1, hint: String = "Look at your other devices.", problem: String = "null") -> String {
        #"{"requires2FA":true,"id":"\#(id)","msLeft":\#(msLeft),"authType":"trustedDeviceSecondaryAuth","trustedPhoneNumbers":[],"codesSent":\#(codesSent),"codeHint":"\#(hint)","codeProblem":\#(problem)}"#
    }

    private func open(_ challenge: String) -> StandInComputer.Answer { .data(#"{"request":\#(challenge),"isSignedIn":false}"#) }

    /// Somebody adds their first account, so no list can say that its code is over.
    private func modelWithCodeOfANewAccount(msLeft: Int) async -> HelperViewModel {
        await computer.answer("GET accounts", .data("[]"))
        await computer.answer("POST apple/signin", .data(challenge(msLeft: msLeft)))
        let model = pairedModel(computer)
        await model.signInAppleAccount(appleId: "new@example.com", password: "secret")
        return model
    }

    func testTheCodeOfANewAccountLeavesTheScreenWhenItsTimeIsOver() async throws {
        for (isSignedIn, error, toast) in [(false, over, nil), (true, nil, "Apple Account added. New installs use it")] as [(Bool, String?, String?)] {
            await computer.answer("GET apple/code-requests/request", .data(#"{"request":null,"isSignedIn":\#(isSignedIn)}"#))
            let model = await modelWithCodeOfANewAccount(msLeft: 0)
            defer { model.clearPairing() }
            XCTAssertEqual(model.appleCodes.first?.appleId, "new@example.com")
            if isSignedIn { await computer.answer("GET accounts", .data("[\(StandInComputer.account("new"))]")) }
            try await eventually("the code goes") { model.appleCodes.isEmpty }
            XCTAssertEqual(model.errorMessage, error)
            XCTAssertEqual(model.toastMessage, toast)
        }
        let sent = await computer.count("POST apple/signin")
        XCTAssertEqual(sent, 2, "looking sends no password")
    }

    func testTheCodeIsLookedAtAgainWheneverThePhoneLooksAtTheComputer() async throws {
        let model = await modelWithCodeOfANewAccount(msLeft: 600_000)
        defer { model.clearPairing() }
        // An older computer does not know the question, and one that is away gives no answer. Neither ends a code.
        for silent in [StandInComputer.Answer.refusal(404, "Not found."), .lost, .data(#"{"request":\#(challenge(msLeft: 500_000)),"isSignedIn":false}"#)] {
            await computer.answer("GET apple/code-requests/request", silent)
            await model.refreshAll()
            XCTAssertFalse(model.appleCodes.isEmpty)
        }
        await computer.answer("GET apple/code-requests/request", .data(#"{"request":null,"isSignedIn":false}"#))
        await model.refreshAll()
        XCTAssertTrue(model.appleCodes.isEmpty)
        XCTAssertEqual(model.errorMessage, over)
    }

    private struct Settings: View {
        let model: HelperViewModel
        @State private var isOpen = true
        var body: some View { Color.clear.sheet(isPresented: $isOpen) { AppleAccountSheet(model: model, mode: .add) } }
    }

    /// Like after a sign-in on this phone. When the code is only over, the sheet stays and says so.
    func testTheSheetClosesWhenSomebodySignedInWithTheCodeElsewhere() async throws {
        UIView.setAnimationsEnabled(false)
        defer { UIView.setAnimationsEnabled(true) }
        // It looks with each refresh, and by itself when the time is over.
        let looks: [(isSignedIn: Bool, before: [String], toast: String?, look: @MainActor (HelperViewModel) async -> Void)] = [
            (false, [], nil, { await $0.refreshAll() }),
            (true, [], "Apple Account added. New installs use it", { await $0.refreshAll() }),
            (true, ["one"], "Apple Account added. New installs still use one@example.com", { await $0.checkAppleCode(for: "new@example.com") }),
        ]
        for (isSignedIn, before, toast, look) in looks {
            let model = await modelWithCodeOfANewAccount(msLeft: 600_000)
            model.accounts = try before.map { try decoded(AccountDTO.self, StandInComputer.account($0)) }
            model.primarySigningAccountId = before.first ?? ""
            defer { model.clearPairing() }
            let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
            let window = UIWindow(windowScene: scene)
            window.rootViewController = UIHostingController(rootView: Settings(model: model))
            window.makeKeyAndVisible()
            defer { window.isHidden = true }
            try await eventually("the sheet is open") { window.rootViewController?.presentedViewController?.isBeingPresented == false }
            // A wrong code before that does not hold it open.
            model.appleCodes[0].error = "That code was wrong. Enter the newest code from Apple."
            await computer.answer("GET apple/code-requests/request", .data(#"{"request":null,"isSignedIn":\#(isSignedIn)}"#))
            let after = before + (isSignedIn ? ["new"] : [])
            await computer.answer("GET accounts", .data("[\(after.map { StandInComputer.account($0) }.joined(separator: ","))]"))
            await look(model)
            XCTAssertTrue(model.appleCodes.isEmpty)
            if isSignedIn {
                try await eventually("the sheet closes") { window.rootViewController?.presentedViewController == nil }
                XCTAssertEqual(model.toastMessage, toast)
                try await eventually("the list has it") { model.accounts.map(\.id) == after }
            } else {
                try await Task.sleep(nanoseconds: 1_000_000_000)
                XCTAssertNotNil(window.rootViewController?.presentedViewController)
                XCTAssertEqual(model.errorMessage, over)
            }
        }
    }

    /// The phone asked for the list a moment before the sign-in, and has the answer a moment after it.
    func testAnOlderListDoesNotTakeAwayWhoHasJustSignedIn() async throws {
        for isOnThisPhone in [true, false] {
            let model = await modelWithCodeOfANewAccount(msLeft: 600_000)
            defer { model.clearPairing() }
            await computer.answer("GET apple/code-requests/request", isOnThisPhone ? open(challenge(msLeft: 5_000)) : .data(#"{"request":null,"isSignedIn":true}"#))
            await computer.answer("POST apple/2fa", .data(StandInComputer.account("new")))
            await computer.hold("GET accounts")
            await computer.hold("GET devices")
            let (lists, devices) = (await computer.count("GET accounts"), await computer.count("GET devices"))
            let refresh = Task { await model.refreshAll() }
            try await eventually("it has asked for the list") { await computer.count("GET accounts") > lists }
            let press = isOnThisPhone ? Task { await model.submitAppleCode("123456", for: "new@example.com") } : nil
            if isOnThisPhone { try await eventually("somebody has signed in here") { model.accounts.map(\.id) == ["new"] } }
            await computer.answerHeld(lists + 1, of: "GET accounts", .data("[]"))
            if !isOnThisPhone {
                // It hears that somebody has signed in elsewhere, and asks who that is.
                try await eventually("it asks again") { await computer.count("GET accounts") > lists + 1 }
                await computer.answerHeld(lists + 2, of: "GET accounts", .data("[\(StandInComputer.account("new"))]"))
            }
            try await eventually("it has taken over the list") { await computer.count("GET devices") > devices }
            XCTAssertEqual(model.accounts.map(\.id), ["new"], isOnThisPhone ? "on this phone" : "elsewhere")
            await computer.answer("GET accounts", .data("[\(StandInComputer.account("new"))]"))
            await computer.release("GET accounts")
            await computer.release("GET devices")
            await refresh.value
            await press?.value
            XCTAssertEqual(model.accounts.map(\.id), ["new"])
        }
    }

    /// Each account has its own, and nothing else has to wait for them.
    func testASignInThatEndsLeavesTheOtherOneBusy() async throws {
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await computer.hold("POST apple/signin")
        var presses: [Task<Void, Never>] = []
        for (number, appleId) in ["one@example.com", "two@example.com"].enumerated() {
            presses.append(Task { await model.signInAppleAccount(appleId: appleId, password: "secret") })
            try await eventually("\(appleId) is on its way") { await computer.count("POST apple/signin") == number + 1 }
        }
        await computer.answerHeld(1, of: "POST apple/signin", .refusal(400, "Apple refused it."))
        try await eventually("one of them has ended") { model.errorMessage != nil }
        XCTAssertNil(model.goingOn(with: "one@example.com"))
        XCTAssertEqual(model.goingOn(with: "Two@example.com"), .signsIn)
        XCTAssertFalse(model.isLoading)
        await computer.answerHeld(2, of: "POST apple/signin", .refusal(400, "Apple refused it."))
        for press in presses { await press.value }
        XCTAssertTrue(model.appleErrands.isEmpty)
    }

    /// Somebody asks for an SMS on the computer. The phone says where to look now, and keeps what it said otherwise.
    func testTheWholeRequestIsTakenOverWhenThePhoneLooks() async throws {
        let wrong = "That code was wrong. Enter the newest code from Apple."
        let looks: [(what: String, answer: String, id: String, hint: String, problem: String?, news: String?)] = [
            ("only time has passed", challenge(msLeft: 5_000), "request", "Look at your other devices.", nil, nil),
            ("an SMS instead", challenge(msLeft: 5_000, codesSent: 2, hint: "Sent by SMS."), "request", "Sent by SMS.", nil, "Apple sent a new code."),
            ("another one the same way", challenge(msLeft: 5_000, codesSent: 2), "request", "Look at your other devices.", nil, "Apple sent a new code."),
            ("none was sent", challenge(msLeft: 5_000, problem: #""Apple did not send a code.""#), "request", "Look at your other devices.", "Apple did not send a code.", nil),
            ("Apple asked once more", challenge(msLeft: 5_000, id: "next"), "next", "Look at your other devices.", nil, "Apple sent another code. Enter that one."),
        ]
        for look in looks {
            let model = await modelWithCodeOfANewAccount(msLeft: 600_000)
            defer { model.clearPairing() }
            model.appleCodes[0].error = wrong
            await computer.answer("GET apple/code-requests/request", open(look.answer))
            let left = await model.checkAppleCode(for: "new@example.com")
            XCTAssertEqual(left, 5_000, look.what)
            let pending = try XCTUnwrap(model.appleCodes.first, look.what)
            XCTAssertEqual([pending.requestId, pending.codeHint, pending.codeProblem, pending.news], [look.id, look.hint, look.problem, look.news], look.what)
            XCTAssertEqual(pending.password, "secret", look.what)
            XCTAssertEqual(pending.error, wrong, look.what)
        }
    }

    func testOnlyWhatWasTypedForTheCodeBeforeGoes() {
        typealias Code = PendingAppleAuthContext.Code
        let (first, second, next) = (Code(requestId: "request", codesSent: 1), Code(requestId: "request", codesSent: 2), Code(requestId: "next", codesSent: 1))
        let press = AppleCodePress(on: first, typed: "123")
        for (what, typed, before, now, pressed, left) in [
            ("no new code", "123", first, first, nil, "123"),
            ("another screen asked for it", "123", first, second, nil, ""),
            ("Apple asked once more", "123", first, next, nil, ""),
            ("it stood there before the press", "123", first, second, press, ""),
            ("typed since the press, so it can be the new one", "654321", first, second, press, "654321"),
            ("the press was for an older one", "654321", second, next, press, ""),
        ] as [(String, String, Code, Code, AppleCodePress?, String)] {
            XCTAssertEqual(AppleCodePress.left(of: typed, from: before, to: now, after: pressed), left, what)
        }
    }

    /// The right code was entered on the computer while this phone asked for a new one, or for this one to be checked.
    func testThePhoneAsksWhatBecameOfTheCodeBeforeItSaysToStartOver() async throws {
        let refusal = "This sign-in to Apple is over. Sign in again."
        let presses: [(String, @MainActor (HelperViewModel) async -> Void)] = [
            ("POST apple/2fa/resend", { await $0.requestNewAppleCode(for: "new@example.com") }), ("POST apple/2fa", { await $0.submitAppleCode("123456", for: "new@example.com") }),
        ]
        for (call, press) in presses {
            await computer.answer(call, .over(refusal))
            for (what, state, id, error, toast) in [
                ("somebody signed in", .data(#"{"request":null,"isSignedIn":true}"#), nil, nil, "Apple Account added. New installs use it"),
                ("another code is open", open(challenge(msLeft: 5_000, id: "next")), "next", nil, nil),
                ("it is over", .data(#"{"request":null,"isSignedIn":false}"#), nil, refusal, nil),
                ("an older computer", .refusal(404, "Not found."), nil, refusal, nil),
            ] as [(String, StandInComputer.Answer, String?, String?, String?)] {
                let model = await modelWithCodeOfANewAccount(msLeft: 600_000)
                defer { model.clearPairing() }
                await computer.answer("GET apple/code-requests/request", state)
                await computer.answer("GET accounts", .data("[\(toast == nil ? "" : StandInComputer.account("new"))]"))
                await press(model)
                XCTAssertEqual(model.appleCodes.first?.requestId, id, "\(call), \(what)")
                XCTAssertEqual(model.errorMessage, error, "\(call), \(what)")
                XCTAssertEqual(model.toastMessage, toast, "\(call), \(what)")
            }
        }
    }

    /// Another one can be open by the time it arrives, and then the computer sends nothing to Apple.
    func testACodeSaysForWhichRequestItWasTyped() async throws {
        for id in ["request", nil] as [String?] {
            let asked = id.map { challenge(msLeft: 600_000, id: $0) } ?? #"{"requires2FA":true,"authType":"trustedDeviceSecondaryAuth","trustedPhoneNumbers":[]}"#
            let model = await modelWithCodeOfANewAccount(msLeft: 600_000)
            defer { model.clearPairing() }
            model.open(nil)
            await computer.answer("POST apple/signin", .data(asked))
            await computer.answer("POST apple/accounts/one/code-request", .data(asked))
            for call in ["POST apple/2fa", "POST apple/accounts/one/reauth/2fa"] { await computer.answer(call, .refusal(400, "Not now.")) }
            await model.signInAppleAccount(appleId: "new@example.com", password: "secret")
            await model.submitAppleCode("123456", for: "new@example.com")
            model.accounts = [try decoded(AccountDTO.self, waiting())]
            await model.reauthenticateAppleAccount(accountId: "one", onlyOpensCode: true)
            await model.submitAppleCode("654321", for: "one@example.com")
            let sent = [await computer.bodies("POST apple/2fa").last, await computer.bodies("POST apple/accounts/one/reauth/2fa").last]
            let named = id.map { ["requestId": $0] } ?? [:]
            XCTAssertEqual(sent, [["appleId": "new@example.com", "password": "secret", "code": "123456"].merging(named) { $1 }, ["code": "654321"].merging(named) { $1 }], id ?? "an older computer")
        }
    }

    /// Somebody has started another sign-in with another password. This form cannot use its code, and says where to go on.
    func testACodeForAnotherPasswordTakesTheFieldAway() async throws {
        let elsewhere = "This code belongs to a newer sign-in with another password. Enter it where that one was started."
        let presses: [(String, @MainActor (HelperViewModel) async -> Void)] = [
            ("POST apple/2fa", { await $0.submitAppleCode("123456", for: "new@example.com") }), ("POST apple/2fa/resend", { await $0.requestNewAppleCode(for: "new@example.com") }),
            ("POST apple/2fa/sms", { await $0.requestNewAppleCode(for: "new@example.com", phoneId: 1) }),
        ]
        await computer.answer("GET apple/code-requests/request", .data(#"{"request":null,"isSignedIn":false}"#))
        for (call, press) in presses {
            await computer.answer(call, .over(elsewhere, code: "APPLE_2FA_OTHER_SIGN_IN"))
            let model = await modelWithCodeOfANewAccount(msLeft: 600_000)
            defer { model.clearPairing() }
            let sheet = try ScreenReader(AppleAccountSheet(model: model, mode: .add, code: "123456"))
            defer { sheet.close() }
            try await sheet.settle()
            await press(model)
            try await sheet.settle()
            XCTAssertTrue(model.appleCodes.isEmpty, call)
            XCTAssertTrue(sheet.texts().contains(elsewhere), "\(call): \(sheet.texts())")
            XCTAssertTrue(sheet.texts().contains("Sign In"), "\(call): \(sheet.texts())")
        }
    }

    /// Six digits stand in the field when the time is over. The next request is for another code.
    func testWhatWasTypedGoesWithItsCode() async throws {
        let model = await modelWithCodeOfANewAccount(msLeft: 600_000)
        defer { model.clearPairing() }
        // Not 123456, because that is the example in the empty field.
        let sheet = try ScreenReader(AppleAccountSheet(model: model, mode: .add, code: "482913"))
        defer { sheet.close() }
        try await sheet.settle()
        XCTAssertTrue(sheet.texts().contains("482913"), "\(sheet.texts())")
        await computer.answer("GET apple/code-requests/request", .data(#"{"request":null,"isSignedIn":false}"#))
        await model.checkAppleCode(for: "new@example.com")
        try await sheet.settle()
        XCTAssertTrue(sheet.texts().contains(over), "\(sheet.texts())")

        await computer.answer("POST apple/signin", .data(challenge(msLeft: 600_000, id: "next")))
        await model.signInAppleAccount(appleId: "new@example.com", password: "secret")
        try await sheet.settle()
        XCTAssertTrue(sheet.texts().contains("Submit Code"), "\(sheet.texts())")
        XCTAssertFalse(sheet.texts().contains("482913"), "\(sheet.texts())")
        // A new code for the same request is another matter, see above.
        XCTAssertEqual(AppleCodePress.left(of: "482913", from: .init(requestId: "request", codesSent: 1), to: nil, after: AppleCodePress(on: .init(requestId: "request", codesSent: 1), typed: "")), "")
    }

    /// The computer cannot use what it has saved. The same button would only fail again, so the sheet asks for the password.
    func testASheetThatCannotUseTheSavedPasswordAsksForIt() async throws {
        let why = "SideLink can no longer read the saved password of this Apple Account. Enter it once more."
        let refused = "Apple refused the saved password. SideLink does not send it again."
        func account(_ status: String, _ needs: String, _ why: String) -> String {
            #"{"id":"one","appleId":"one@example.com","teamId":"T","teamName":"Team","accountType":"free","status":"\#(status)","needs":\#(needs),"waitsBecause":"\#(why)"}"#
        }
        for (what, before, answer, after, says) in [
            ("it waits, and the password cannot be read", account("unauthenticated", #""sign-in""#, "x"), .over(why, code: "APPLE_REAUTH_REQUIRED"), account("unauthenticated", #""password""#, why), why),
            ("it still works", account("active", "null", ""), .over(why, code: "APPLE_REAUTH_REQUIRED"), account("active", "null", ""), why),
            ("Apple refuses it", account("unauthenticated", #""sign-in""#, "x"), .over("Apple did not accept it.", code: "APPLE_AUTH_FAILED"), account("session_expired", #""password""#, refused), refused),
        ] as [(String, String, StandInComputer.Answer, String, String)] {
            await computer.answer("GET accounts", .data("[\(before)]"), .data("[\(after)]"))
            await computer.answer("POST apple/accounts/one/reauth", answer)
            let model = pairedModel(computer)
            defer { model.clearPairing() }
            await model.refreshAll()
            let account = try XCTUnwrap(model.accounts.first, what)
            guard case .reauth = AppleAccountSheetMode.signIn(to: account) else { return XCTFail("\(what): it opens with what is saved") }
            let sheet = try ScreenReader(AppleAccountSheet(model: model, mode: .signIn(to: account)))
            defer { sheet.close() }
            try await eventually("\(what): the form is there") { sheet.texts().contains("Password") || sheet.texts().contains("Sign In to Apple") }
            try await sheet.settle()
            let texts = sheet.texts()
            XCTAssertEqual(texts.filter { $0 == says }.count, 1, "\(what): \(texts)")
            XCTAssertTrue(texts.contains("one@example.com"), "\(what): the address is ready, \(texts)")
            XCTAssertTrue(texts.contains("Sign In"), "\(what): \(texts)")
            XCTAssertFalse(texts.contains("Sign In to Apple Again"), "\(what): \(texts)")
        }
        let sent = await computer.count("POST apple/accounts/one/reauth")
        XCTAssertEqual(sent, 3, "each sheet has tried once")
    }

    /// Somebody asks for a code for a new account, closes its sheet and opens the code of another one before the answer is here.
    func testAnAnswerChangesOnlyTheCodeOfItsOwnAccount() async throws {
        let over = "This sign-in to Apple is over. Sign in again."
        let waits = try decoded(AccountDTO.self, waiting())
        for (what, answer, own, problem) in [
            ("a new code", .data(challenge(msLeft: 5_000, codesSent: 2, hint: "Sent by SMS.")), "Sent by SMS.", nil),
            ("no new code", .refusal(400, "Not now."), "Look at your other devices.", "Not now."),
            ("it is over", .over(over), nil, over),
        ] as [(String, StandInComputer.Answer, String?, String?)] {
            let model = await modelWithCodeOfANewAccount(msLeft: 600_000)
            defer { model.clearPairing() }
            model.accounts = [waits]
            await computer.answer("POST apple/2fa/resend", answer)
            await computer.answer("GET apple/code-requests/request", .refusal(404, "Not found."))
            await computer.answer("POST apple/accounts/one/code-request", .data(challenge(msLeft: 600_000, id: "theirs", hint: "Theirs.")))
            await computer.hold("POST apple/2fa/resend")
            let press = Task { await model.requestNewAppleCode(for: "new@example.com") }
            try await eventually("it is on its way") { model.goingOn(with: "new@example.com") == .sendsCode }
            await model.reauthenticateAppleAccount(accountId: "one", onlyOpensCode: true)

            // Each has its own, and each sheet finds it. The new account is not in the list, and there is a way back to it.
            XCTAssertEqual(model.appleCodes.map(\.requestId), ["request", "theirs"], what)
            XCTAssertEqual(AppleAccountSheetMode.signIn(to: waits).openCode(model.appleCodes, accounts: model.accounts, typed: nil)?.requestId, "theirs", what)
            XCTAssertEqual(AppleAccountSheetMode.add.openCode(model.appleCodes, accounts: model.accounts, typed: nil)?.requestId, "request", what)

            await computer.release("POST apple/2fa/resend")
            await press.value
            XCTAssertEqual(model.appleCode(for: "new@example.com")?.codeHint, own, what)
            XCTAssertEqual(model.appleSignInProblem(for: "new@example.com"), problem, what)
            let theirs = try XCTUnwrap(model.appleCode(for: "one@example.com"), what)
            XCTAssertEqual([theirs.requestId, theirs.codeHint, theirs.news], ["theirs", "Theirs.", nil], what)
            XCTAssertNil(model.appleSignInProblem(for: "one@example.com"), what)
            XCTAssertTrue(model.appleErrands.isEmpty, what)
        }
    }

    /// Before the phone has even looked whether the computer is there.
    func testOnePressForACodeKeepsEveryOtherOneWaiting() async throws {
        let model = await modelWithCodeOfANewAccount(msLeft: 600_000)
        defer { model.clearPairing() }
        await computer.answer("POST apple/2fa/resend", .data(challenge(msLeft: 5_000, codesSent: 2)))
        model.invalidateDailyOperationsAuthority(message: nil)
        await computer.hold("GET today")
        var presses = [Task { await model.requestNewAppleCode(for: "new@example.com") }]
        try await eventually("the button is busy") { !model.appleErrands.isEmpty }
        presses += [
            Task { await model.requestNewAppleCode(for: "new@example.com") },
            Task { await model.requestNewAppleCode(for: "new@example.com", phoneId: 1) },
            Task { await model.submitAppleCode("123456", for: "new@example.com") },
        ]
        await computer.release("GET today")
        for press in presses { await press.value }
        let sent = [await computer.count("POST apple/2fa/resend"), await computer.count("POST apple/2fa/sms"), await computer.count("POST apple/2fa")]
        XCTAssertEqual(sent, [1, 0, 0])
        XCTAssertTrue(model.appleErrands.isEmpty)
        XCTAssertEqual(model.appleCodes.first?.codesSent, 2)
        XCTAssertNil(model.errorMessage)
    }

    /// The pairing was ended on the computer. Whatever was asked about an account says so, and then nothing is asked any more.
    func testEveryRequestAboutAnAccountHearsThatThePairingIsOver() async throws {
        let asks: [(String, @MainActor (HelperViewModel) async -> Void)] = [
            ("POST apple/signin", { await $0.signInAppleAccount(appleId: "other@example.com", password: "secret") }),
            ("POST apple/accounts/one/reauth", { await $0.reauthenticateAppleAccount(accountId: "one") }),
            ("POST apple/accounts/one/code-request", { await $0.reauthenticateAppleAccount(accountId: "one", onlyOpensCode: true) }),
            ("POST apple/2fa", { await $0.submitAppleCode("123456", for: "new@example.com") }),
            ("POST apple/2fa/resend", { await $0.requestNewAppleCode(for: "new@example.com") }),
            ("POST apple/2fa/sms", { await $0.requestNewAppleCode(for: "new@example.com", phoneId: 1) }),
            ("GET apple/code-requests/request", { await $0.checkAppleCode(for: "new@example.com") }),
            ("DELETE apple/accounts/one", { await $0.deleteAppleAccount("one") }),
        ]
        for (call, ask) in asks {
            let model = await modelWithCodeOfANewAccount(msLeft: 600_000)
            defer { model.clearPairing() }
            model.accounts = [try decoded(AccountDTO.self, waiting())]
            await computer.answer(call, .refusal(401, "Pair this device first."))
            await ask(model)
            XCTAssertNil(model.currentPairingIdentity(), call)
            XCTAssertTrue(model.appleCodes.isEmpty, call)
            XCTAssertEqual(model.errorMessage, "Your computer does not know this device any more. Pair again.", call)
        }

        // By itself too, and then it stops.
        let model = await modelWithCodeOfANewAccount(msLeft: 0)
        defer { model.clearPairing() }
        let before = await computer.count("GET apple/code-requests/request")
        try await eventually("it has looked") { model.appleCodes.isEmpty }
        try await Task.sleep(nanoseconds: 1_500_000_000)
        let after = await computer.count("GET apple/code-requests/request")
        XCTAssertEqual(after, before + 1)
        XCTAssertTrue(model.appleCodeWatches.isEmpty)
    }

    /// The phone looked, then somebody asked for an SMS here, and only then the answer to the look came.
    func testAnOlderAnswerTakesNothingBack() async throws {
        let model = await modelWithCodeOfANewAccount(msLeft: 600_000)
        defer { model.clearPairing() }
        await computer.answer("GET apple/code-requests/request", open(challenge(msLeft: 5_000)))
        await computer.answer("POST apple/2fa/sms", .data(challenge(msLeft: 5_000, codesSent: 2, hint: "Sent by SMS.")))
        await computer.hold("GET apple/code-requests/request")
        let look = Task { await model.checkAppleCode(for: "new@example.com") }
        for _ in 0 ..< 200 where await computer.count("GET apple/code-requests/request") == 0 { try await Task.sleep(nanoseconds: 10_000_000) }
        await model.requestNewAppleCode(for: "new@example.com", phoneId: 1)
        await computer.release("GET apple/code-requests/request")
        _ = await look.value
        XCTAssertEqual(model.appleCodes.first?.codesSent, 2)
        XCTAssertEqual(model.appleCodes.first?.codeHint, "Sent by SMS.")
        XCTAssertNil(model.appleCodes.first?.news)
    }

    func testACodeThatOnlyItsLastCheckKeepsOpenIsNotAskedAboutAllTheTime() async throws {
        await computer.answer("GET apple/code-requests/request", open(challenge(msLeft: 0)))
        let model = await modelWithCodeOfANewAccount(msLeft: 0)
        defer { model.clearPairing() }
        try await Task.sleep(nanoseconds: 2_500_000_000)
        let looks = await computer.count("GET apple/code-requests/request")
        XCTAssertEqual(looks, 1)
        XCTAssertFalse(model.appleCodes.isEmpty)
    }

    /// The list still says that the account waits for a code, and somebody has just entered it on the computer.
    func testOpeningACodeThatWasJustUsedTellsNobodyToStartOver() async throws {
        await computer.answer("GET accounts", .data("[\(waiting())]"), .data("[\(StandInComputer.account("one"))]"))
        await computer.answer("POST apple/accounts/one/code-request", .data("null"))
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        await model.refreshAll()
        await model.reauthenticateAppleAccount(accountId: "one", onlyOpensCode: true)
        XCTAssertNil(model.errorMessage)
        XCTAssertEqual(model.accounts.first?.status, "active")
    }

    func testACodeThatIsOnItsWayIsNotCalledOver() async throws {
        let model = await modelWithCodeOfANewAccount(msLeft: 600_000)
        defer { model.clearPairing() }
        await computer.answer("GET apple/code-requests/request", .data(#"{"request":null,"isSignedIn":false}"#))
        await computer.answer("POST apple/2fa", .data(StandInComputer.account("new")))
        await computer.hold("POST apple/2fa")
        let press = Task { await model.submitAppleCode("123456", for: "new@example.com") }
        try await eventually("it is on its way") { model.appleErrands.values.first?.kind == .checksCode }
        await model.checkAppleCode(for: "new@example.com")
        XCTAssertFalse(model.appleCodes.isEmpty)
        await computer.release("POST apple/2fa")
        await press.value
        XCTAssertTrue(model.appleCodes.isEmpty)
        XCTAssertNil(model.errorMessage)
    }

    /// What somebody pressed counts, and not what the list says by the time the sheet is there.
    func testEnterTheCodeOnlyEverOpensACode() async throws {
        let waits = try decoded(AccountDTO.self, waiting())
        let isOver = try decoded(AccountDTO.self, waiting(needs: "sign-in", status: "unauthenticated"))
        let left = PendingAppleAuthContext(mode: .reauth, appleId: "one@example.com", password: "", accountId: "one", requestId: "request")
        let pressed: [(String, AppleAccountSheetMode, PendingAppleAuthContext?)] = [
            ("the list changes after the press", .signIn(to: waits), nil),
            ("the sheet was closed, and the code is over since", .enterCode(left, accounts: [isOver]), left),
        ]
        for (when, mode, pending) in pressed {
            await computer.answer("GET accounts", .data("[\(waiting(needs: "sign-in", status: "unauthenticated"))]"))
            await computer.answer("POST apple/accounts/one/code-request", .data("null"))
            let model = pairedModel(computer)
            defer { model.clearPairing() }
            await model.refreshAll()
            model.open(pending)
            let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
            let window = UIWindow(windowScene: scene)
            window.rootViewController = UIHostingController(rootView: AppleAccountSheet(model: model, mode: mode))
            window.makeKeyAndVisible()
            defer { window.isHidden = true }
            try await eventually("it says that the code is over") { model.errorMessage == self.over && !model.isLoading }
            XCTAssertTrue(model.appleCodes.isEmpty, when)
        }
        let (read, sent) = (await computer.count("POST apple/accounts/one/code-request"), await computer.count("POST apple/accounts/one/reauth"))
        XCTAssertEqual(read, 2)
        XCTAssertEqual(sent, 0, "no password goes out")
        // Its other button is the press that signs in.
        guard case .reauth(_, false) = AppleAccountSheetMode.signIn(to: isOver) else { return XCTFail("signing in again is its own press") }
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
