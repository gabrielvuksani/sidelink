import Foundation
import SwiftUI

// MARK: - Apple Account Authentication

extension HelperViewModel {

    // MARK: One code for each account

    /// The code that is open for this account.
    func appleCode(for appleId: String) -> PendingAppleAuthContext? {
        appleCodes.first { $0.isFor(appleId) }
    }

    /// It takes the place of an older one for the same account, and of no other. The same request stays where it is, and
    /// only what the computer says about it is new.
    func openAppleCode(_ code: PendingAppleAuthContext) {
        appleSignInProblems[code.id] = nil
        guard let place = appleCodes.firstIndex(where: { $0.id == code.id }) else { return appleCodes.append(code) }
        let before = appleCodes[place]
        let isTheSame = code.requestId != nil && before.requestId == code.requestId && before.pairing == code.pairing
        appleCodes[place] = isTheSame ? before.updated(with: code) : code
    }

    /// Changes what the phone knows about this request, unless that has ended or another one has taken its place.
    @discardableResult
    private func change(_ request: PendingAppleAuthContext, _ change: (inout PendingAppleAuthContext) -> Void) -> Bool {
        guard let place = appleCodes.firstIndex(where: { $0.id == request.id && $0.requestId == request.requestId && $0.pairing == request.pairing }) else { return false }
        change(&appleCodes[place])
        return true
    }

    /// Why the last sign-in or code of this account did not work, for its own sheet.
    func appleSignInProblem(for appleId: String?) -> String? {
        guard let appleId else { return nil }
        return stillHelps(appleCode(for: appleId)?.error ?? appleSignInProblems[PendingAppleAuthContext.key(of: appleId)], about: appleId)
    }

    /// While only the computer can help, also when that becomes known later, the account says what does. So nobody reads
    /// beside it that a new sign-in helps, or about the same lock in other words.
    private func stillHelps(_ words: String?, about appleId: String) -> String? {
        guard let words, wordsUntilALock[PendingAppleAuthContext.key(of: appleId)] == words, let account = account(with: appleId), account.signInWay == .onComputer else { return words }
        return account.whyItWaits ?? words
    }

    /// The same for the screen behind, whenever the phone has read its accounts.
    func keepWhatStillHelps() {
        guard let appleId = wordsUntilALock.first(where: { $0.value == errorMessage })?.key else { return }
        let words = stillHelps(errorMessage, about: appleId)
        if words != errorMessage { errorMessage = words }
    }

    /// The sheet of this account says it, and so does the screen behind, for when no sheet is there. `untilALock` is for
    /// what sends people to a new sign-in, and for a lock itself.
    private func say(_ words: String?, about appleId: String, untilALock: Bool = false) {
        wordsUntilALock[PendingAppleAuthContext.key(of: appleId)] = untilALock ? words : nil
        if let place = appleCodes.firstIndex(where: { $0.isFor(appleId) }) {
            appleCodes[place].error = words
        } else {
            appleSignInProblems[PendingAppleAuthContext.key(of: appleId)] = words
        }
        errorMessage = stillHelps(words, about: appleId)
    }

    /// For every request about an account. When the computer does not know this phone any more, that is the end of all of them.
    private func hear(_ error: Error, about appleId: String, pairingIdentity identity: PairingIdentity) async {
        guard !error.isCancellation, isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
        if case HelperAPIError.appleRefused = error {
            // What its owner can do now is not what it was before the press.
            _ = await readAccounts(for: identity)
            guard isCurrentPairingIdentity(identity) else { return }
        }
        say(error.localizedDescription, about: appleId, untilALock: error.givesWayToALock)
    }

    // MARK: What is going on with an account

    /// The one answer for every press and every screen.
    func goingOn(with appleId: String?) -> AppleErrand.Kind? {
        appleId.flatMap { appleErrands[PendingAppleAuthContext.key(of: $0)]?.kind }
    }

    /// Nothing waits between this question and its note, so one press is one request.
    private func start(_ kind: AppleErrand.Kind, for appleId: String) -> AppleErrand? {
        guard goingOn(with: appleId) == nil else { return nil }
        let errand = AppleErrand(kind, for: appleId)
        appleErrands[PendingAppleAuthContext.key(of: appleId)] = errand
        return errand
    }

    /// After another pairing it is not there any more, and one that has begun since is another one.
    private func end(_ errand: AppleErrand) {
        let key = PendingAppleAuthContext.key(of: errand.appleId)
        if appleErrands[key] == errand { appleErrands[key] = nil }
    }

    // MARK: Signing in

    /// A sign-in belongs to the app and not to the sheet that started it. Whoever waits for it can go, and it goes on.
    private func goesOn(_ errand: AppleErrand, _ work: @escaping @MainActor () async -> Void) async {
        await Task {
            await work()
            end(errand)
        }.value
    }

    func signInAppleAccount(appleId: String, password: String) async {
        let appleId = appleId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let identity = currentPairingIdentity() else {
            say("Pair with your computer before you add an Apple Account", about: appleId)
            return
        }
        guard !appleId.isEmpty, !password.isEmpty else {
            say("Enter your Apple Account and its password", about: appleId)
            return
        }
        guard let errand = start(.signsIn, for: appleId) else { return }
        say(nil, about: appleId)
        await goesOn(errand) { await self.signIn(appleId: appleId, password: password, identity: identity) }
    }

    /// Signs in with what is saved. `onlyOpensCode` sends no password. When the code is over, signing in again is a press
    /// of its own.
    func reauthenticateAppleAccount(accountId: String, onlyOpensCode: Bool = false) async {
        guard let identity = currentPairingIdentity() else {
            _ = requirePairing(for: "sign in to Apple again")
            return
        }
        guard let account = accounts.first(where: { $0.id == accountId }) else {
            errorMessage = "This Apple Account is no longer in SideLink"
            return
        }
        // An older computer gives its requests no name and does not know this question. Its code stays as it is.
        if onlyOpensCode, let code = appleCode(for: account.appleId), code.requestId == nil { return }
        guard let errand = start(onlyOpensCode ? .opensCode : .signsIn, for: account.appleId) else { return }
        say(nil, about: account.appleId)
        applePasswordsToType.remove(accountId)
        await goesOn(errand) { await self.signInAgain(account, onlyOpensCode: onlyOpensCode, identity: identity) }
    }

    private func signIn(appleId: String, password: String, identity: PairingIdentity) async {
        let before = account(with: appleId)
        guard await requireCurrentHostAuthority(for: "add an Apple Account", identity: identity) != nil else {
            if isCurrentPairingIdentity(identity) { say(errorMessage, about: appleId) }
            return
        }

        do {
            let response = try await api.signInAppleAccount(
                baseURL: identity.baseURL,
                token: identity.token,
                appleId: appleId,
                password: password
            )
            guard isCurrentPairingIdentity(identity) else { return }

            if response.requires2FA == true {
                openAppleCode(PendingAppleAuthContext(
                    mode: .signIn,
                    appleId: appleId,
                    password: password,
                    accountId: nil,
                    pairing: identity
                ).updated(with: response))
                return
            }

            guard let account = response.account else {
                say("Apple's answer could not be read. Try again", about: appleId)
                return
            }

            finishAppleSignIn(account)
            await refreshAll(pairingIdentity: identity)
        } catch {
            guard error.isSilence else { return await hear(error, about: appleId, pairingIdentity: identity) }
            await lookAfterSilence(about: appleId, before: before, pairingIdentity: identity)
        }
    }

    private func account(with appleId: String) -> AccountDTO? {
        accounts.first { PendingAppleAuthContext.key(of: $0.appleId) == PendingAppleAuthContext.key(of: appleId) }
    }

    static let noAnswerToSignIn = "Your computer did not answer. Sign in again. If it is still signing in, or Apple has sent a code, it goes on from there."

    /// The computer may be signed in by now or have a code open. So before anybody presses again, this reads what it says.
    /// `before` is the account when they pressed. Nothing tells of a code for an address that is not saved yet. The same
    /// sign-in once more leads to it, because the computer does two equal ones only once.
    private func lookAfterSilence(about appleId: String, before: AccountDTO?, pairingIdentity identity: PairingIdentity) async {
        await BackgroundTime.waitUntilInFront()
        guard isCurrentPairingIdentity(identity) else { return }
        _ = await readAccounts(for: identity)
        guard isCurrentPairingIdentity(identity) else { return }
        if await finishIfSignedIn(appleId, since: before, pairingIdentity: identity) { return }
        let now = account(with: appleId)
        if let now, now.needs == "code", let request = try? await api.openAppleCode(baseURL: identity.baseURL, token: identity.token, accountId: now.id), isCurrentPairingIdentity(identity) {
            return openCode(request, on: now, pairingIdentity: identity)
        }
        // When it did not work, the account may say why by now.
        let why = now?.whyItWaits == before?.whyItWaits ? nil : now?.whyItWaits
        say(why ?? Self.noAnswerToSignIn, about: appleId, untilALock: true)
    }

    /// `before` is the account when they pressed. One that only works as before says nothing about this sign-in.
    private func finishIfSignedIn(_ appleId: String, since before: AccountDTO?, pairingIdentity identity: PairingIdentity) async -> Bool {
        guard let now = account(with: appleId), now.status == "active", before?.status != "active" || now.lastAuthAt != before?.lastAuthAt else { return false }
        finishAppleSignIn(now, isNew: before == nil)
        await refreshAll(pairingIdentity: identity)
        return true
    }

    private func openCode(_ request: HelperAppleAuthPayloadDTO, on account: AccountDTO, pairingIdentity identity: PairingIdentity) {
        openAppleCode(PendingAppleAuthContext(
            mode: .reauth,
            appleId: account.appleId,
            password: "",
            accountId: account.id,
            pairing: identity
        ).updated(with: request))
    }

    private func signInAgain(_ account: AccountDTO, onlyOpensCode: Bool, identity: PairingIdentity) async {
        let accountId = account.id
        guard await requireCurrentHostAuthority(for: "sign in to Apple again", identity: identity) != nil else {
            if isCurrentPairingIdentity(identity) { say(errorMessage, about: account.appleId) }
            return
        }

        do {
            let response = onlyOpensCode
                ? try await api.openAppleCode(baseURL: identity.baseURL, token: identity.token, accountId: accountId)
                : try await api.reauthenticateAppleAccount(baseURL: identity.baseURL, token: identity.token, accountId: accountId)
            guard isCurrentPairingIdentity(identity) else { return }

            guard let response else {
                endCode(for: account.appleId)
                await refreshAll(pairingIdentity: identity)
                // Somebody can have signed in since the list was read, and then nobody has to start over. After a lock, or
                // when something has to be typed, the account says what helps.
                let now = accounts.first { $0.id == accountId }
                if isCurrentPairingIdentity(identity), now?.status != "active", now?.signInWay ?? .saved == .saved {
                    say(Self.appleCodeIsOver, about: account.appleId, untilALock: true)
                }
                return
            }
            if response.requires2FA == true { return openCode(response, on: account, pairingIdentity: identity) }

            finishAppleSignIn(response.account ?? account)
            await refreshAll(pairingIdentity: identity)
        } catch {
            if error.isSilence {
                guard onlyOpensCode else { return await lookAfterSilence(about: account.appleId, before: account, pairingIdentity: identity) }
                guard isCurrentPairingIdentity(identity) else { return }
                let hasCode = appleCode(for: account.appleId) != nil
                return say(hasCode ? Self.noAnswerToOpening : Self.noAnswerToSignIn, about: account.appleId, untilALock: !hasCode)
            }
            if case HelperAPIError.appleRefused(let refusal) = error, refusal.code == "APPLE_REAUTH_REQUIRED", isCurrentPairingIdentity(identity) { applePasswordsToType.insert(accountId) }
            await hear(error, about: account.appleId, pairingIdentity: identity)
        }
    }

    /// `isNew` when the list may have it already, and only now somebody hears of it.
    private func finishAppleSignIn(_ account: AccountDTO, isNew: Bool = false) {
        endCode(for: account.appleId)
        appleSignInProblems[PendingAppleAuthContext.key(of: account.appleId)] = nil
        applePasswordsToType.remove(account.id)
        // The whole list comes later, and new installs take only an account that is signed in.
        let place = accounts.firstIndex { $0.id == account.id }
        if let place { accounts[place] = account } else { accounts.append(account) }
        let isFirst = account.status == "active" && (primarySigningAccountId.isEmpty || isNew && primarySigningAccountId == account.id)
        if isFirst { setPrimarySigningAccount(account.id, showConfirmation: false) }
        if place == nil || isNew {
            toastMessage = "Apple Account added. " + (isFirst ? "New installs use it" : usedForNewInstalls(besides: account))
        } else {
            toastMessage = isFirst ? "Signed in to Apple. New installs use this Apple Account" : "Signed in to Apple"
        }
    }

    private func usedForNewInstalls(besides added: AccountDTO) -> String {
        guard let other = primaryActiveSigningAccount, other.id != added.id else { return "Choose in Settings what new installs use" }
        return "New installs still use \(other.appleId)"
    }

    /// A code for another account stays open.
    private func endCode(for appleId: String) {
        appleCodes.removeAll { $0.isFor(appleId) }
    }

    // MARK: A press for a code

    /// Gives back the code as it was on the screen and the account as it was then, or nothing when something goes on with
    /// this account already, or when another code has come meanwhile. Whoever gets an errand has to end it.
    private func begin(_ kind: AppleErrand.Kind, for appleId: String) async -> (code: PendingAppleAuthContext, errand: AppleErrand, identity: PairingIdentity, before: AccountDTO?)? {
        guard let errand = start(kind, for: appleId) else { return nil }
        let before = account(with: appleId)
        guard let code = appleCode(for: appleId), let identity = code.pairing, isCurrentPairingIdentity(identity) else {
            endCode(for: appleId)
            say("Apple is not waiting for a code", about: appleId)
            end(errand)
            return nil
        }
        change(code) {
            $0.error = nil
            $0.news = nil
        }
        errorMessage = nil
        let isReady = await requireCurrentHostAuthority(for: "enter a code from Apple", identity: identity) != nil
        guard isReady, isCurrentPairingIdentity(identity), appleCode(for: appleId)?.code == code.code else {
            if !isReady, isCurrentPairingIdentity(identity) { change(code) { $0.error = errorMessage } }
            end(errand)
            return nil
        }
        return (code, errand, identity, before)
    }

    func submitAppleCode(_ typed: String, for appleId: String) async {
        let trimmedCode = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmedCode.count == 6, trimmedCode.allSatisfy(\.isNumber) else {
            say("Enter the 6-digit code from Apple", about: appleId)
            return
        }
        guard let (code, errand, identity, before) = await begin(.checksCode, for: appleId) else { return }
        defer { end(errand) }

        do {
            let account: AccountDTO
            switch code.mode {
            case .signIn:
                account = try await api.submitAppleAccount2FA(
                    baseURL: identity.baseURL,
                    token: identity.token,
                    appleId: code.appleId,
                    password: code.password,
                    code: trimmedCode,
                    requestId: code.requestId
                )
            case .reauth:
                guard let accountId = code.accountId else {
                    say("SideLink lost track of this sign-in. Sign in again", about: appleId)
                    return
                }
                account = try await api.submitAppleAccountReauth2FA(
                    baseURL: identity.baseURL,
                    token: identity.token,
                    accountId: accountId,
                    code: trimmedCode,
                    requestId: code.requestId
                )
            }
            guard isCurrentPairingIdentity(identity) else { return }

            finishAppleSignIn(account)
            await refreshAll(pairingIdentity: identity)
        } catch {
            await hearRefusal(error, about: code, before: before, pairingIdentity: identity)
        }
    }

    /// Another code by SMS to one of the phones, or without one the same way as before.
    func requestNewAppleCode(for appleId: String, phoneId: Int? = nil) async {
        guard let (code, errand, identity, before) = await begin(.sendsCode, for: appleId) else { return }
        defer { end(errand) }

        do {
            let request: HelperAppleAuthPayloadDTO?
            if let phoneId {
                request = try await api.requestAppleSMS(
                    baseURL: identity.baseURL,
                    token: identity.token,
                    appleId: code.appleId,
                    requestId: code.requestId,
                    phoneId: phoneId
                )
            } else {
                request = try await api.requestNewAppleCode(
                    baseURL: identity.baseURL,
                    token: identity.token,
                    appleId: code.appleId,
                    requestId: code.requestId
                )
            }
            guard isCurrentPairingIdentity(identity) else { return }
            let isStillOpen = change(code) {
                if let request { $0 = $0.updated(with: request) }
                $0.news = nil
            }
            guard isStillOpen else { return }
            toastMessage = "Apple sent a new code" + (appleCodes.count > 1 ? " for \(code.appleId)" : "")
        } catch {
            await hearRefusal(error, about: code, before: before, pairingIdentity: identity)
        }
    }

    /// A wrong code can be typed again. When the request itself is over, only a new sign-in helps, so the code field
    /// goes. Before anybody is told to start over, this asks what became of the request.
    private func hearRefusal(_ error: Error, about code: PendingAppleAuthContext, before: AccountDTO?, pairingIdentity identity: PairingIdentity) async {
        guard !error.isCancellation, isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
        if error.isSilence { return await lookAfterSilence(about: code, before: before, pairingIdentity: identity) }
        var request: HelperAppleAuthPayloadDTO?
        if case HelperAPIError.appleRefused(let refusal) = error {
            if refusal.isOver {
                await checkAppleCode(for: code.appleId, because: error, isAnswer: true)
                guard isOpen(code) else { return }
                // The computer did not say, or does not know the question. Its refusal says enough. The accounts come
                // first: a sheet whose code goes without a word closes, as after a sign-in.
                _ = await readAccounts(for: identity)
                let isReplaced = appleCode(for: code.appleId) != nil && !isOpen(code)
                guard isCurrentPairingIdentity(identity), !isReplaced else { return }
                // The list can have ended the code already, without a word.
                if await finishIfSignedIn(code.appleId, since: before, pairingIdentity: identity) { return }
                endCode(for: code.appleId)
                return say(error.localizedDescription, about: code.appleId, untilALock: true)
            }
            request = refusal.request
        }
        let isStillOpen = change(code) {
            if let request { $0 = $0.updated(with: request) }
            $0.error = error.localizedDescription
        }
        if isStillOpen { errorMessage = error.localizedDescription }
    }

    static let noAnswerAboutCode = "Your computer did not answer. Try again."
    static let noAnswerToOpening = "Your computer did not answer. You can still enter the code."

    /// The same for a code. Somebody can be signed in with it by now, or Apple has sent the new one. Then the phone says that.
    private func lookAfterSilence(about code: PendingAppleAuthContext, before: AccountDTO?, pairingIdentity identity: PairingIdentity) async {
        await BackgroundTime.waitUntilInFront()
        guard isCurrentPairingIdentity(identity) else { return }
        if code.requestId == nil {
            // An older computer does not know that question. Its list says whether somebody is signed in.
            _ = await readAccounts(for: identity)
            guard isCurrentPairingIdentity(identity) else { return }
            if await finishIfSignedIn(code.appleId, since: before, pairingIdentity: identity) { return }
            if appleCode(for: code.appleId) == nil { return sayCodeIsOver(for: code.appleId, account(with: code.appleId)) }
        } else {
            await checkAppleCode(for: code.appleId, isAnswer: true)
        }
        // When Apple has refused to send one, the request says that by now.
        guard isCurrentPairingIdentity(identity), let now = appleCode(for: code.appleId), now.code == code.code, now.codeProblem == code.codeProblem else { return }
        change(code) { $0.error = Self.noAnswerAboutCode }
        errorMessage = Self.noAnswerAboutCode
    }

    // MARK: What became of a code

    static let appleCodeIsOver = "That code is no longer valid. Sign in again to get a new one."

    /// To sign in again does not end a lock, for example. Then the account says what does.
    private func sayCodeIsOver(for appleId: String, _ account: AccountDTO?, because error: Error? = nil) {
        say(error?.localizedDescription ?? account?.saysWhatElseHelps ?? Self.appleCodeIsOver, about: appleId, untilALock: true)
    }

    /// Whether this request is still the one that is open for its account here.
    private func isOpen(_ request: PendingAppleAuthContext) -> Bool {
        appleCode(for: request.appleId).map { $0.requestId == request.requestId && $0.pairing == request.pairing } == true
    }

    /// With every look at the computer. `read` is the list it has now.
    func checkAppleCodes(_ read: [AccountDTO]) async {
        for code in appleCodes {
            if code.requestId == nil { endCodeThatIsOver(code, read) } else { await checkAppleCode(for: code.appleId) }
        }
    }

    /// Asks the computer, and never Apple, what can be entered for the open request of this account, also when that is not
    /// saved yet. Gives back how long it can. Nothing when the computer does not say, and then nothing changes here, or
    /// when only the last check keeps it open. `error` says why it is over, when a refusal has just said more than that.
    @discardableResult
    func checkAppleCode(for appleId: String, because error: Error? = nil, isAnswer: Bool = false) async -> Int? {
        guard let pending = appleCode(for: appleId), let id = pending.requestId, let identity = pending.pairing, isCurrentPairingIdentity(identity) else { return nil }
        /// An answer can be older than what is here by now, and the answer to a code that is on its way says more.
        func isStillAboutThis() -> Bool {
            guard isCurrentPairingIdentity(identity), let now = appleCode(for: appleId), now.code == pending.code else { return false }
            return isAnswer || goingOn(with: appleId) != .checksCode
        }

        do {
            guard let state = try await api.appleCodeState(baseURL: identity.baseURL, token: identity.token, requestId: id), isStillAboutThis() else { return nil }
            if let request = state.request {
                change(pending) {
                    var next = $0.updated(with: request)
                    guard next.saysMore(than: $0) else { return }
                    next.news = next.code.news(after: $0.code) ?? next.news
                    $0 = next
                }
                return request.msLeft.flatMap { $0 > 0 ? $0 : nil }
            }

            func read() async throws -> AccountDTO? {
                try await api.listAccounts(baseURL: identity.baseURL, token: identity.token).first { pending.isFor($0.appleId) }
            }
            let account = state.isSignedIn ? try await read() : try? await read()
            guard isStillAboutThis() else { return nil }
            if state.isSignedIn, let account {
                // Somebody has entered it elsewhere. That ends like a sign-in on this phone.
                errorMessage = nil
                finishAppleSignIn(account)
                // On its own, because the end of the code also ends the task that looked.
                Task { await refreshAllSilently(pairingIdentity: identity) }
            } else {
                // The list here can still say what it was before.
                if let account, let place = accounts.firstIndex(where: { $0.id == account.id }) { accounts[place] = account }
                endCode(for: appleId)
                sayCodeIsOver(for: appleId, account, because: error)
            }
        } catch {
            // Any other failure says nothing about the code.
            handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity)
        }
        return nil
    }

    /// Each at the end of its time. The phone can sleep until then, and a new request starts anew.
    func watchAppleCodes() {
        let open = Set(appleCodes.compactMap(\.requestId))
        for (id, watch) in appleCodeWatches where !open.contains(id) {
            watch.cancel()
            appleCodeWatches[id] = nil
        }
        for code in appleCodes {
            guard let id = code.requestId, let first = code.msLeft, appleCodeWatches[id] == nil else { continue }
            appleCodeWatches[id] = Task { [weak self] in
                var left = first
                while true {
                    try? await Task.sleep(for: .milliseconds(left + 500))
                    guard !Task.isCancelled, let self else { return }
                    left = await self.checkAppleCode(for: code.appleId) ?? 10_000
                }
            }
        }
    }

    /// For a computer that does not know that question. Somebody has entered it elsewhere, or its time is over. `read` is what the computer says now. A code that was
    /// asked for a moment ago is not in an older list, so only an account that no longer waits for one ends it.
    private func endCodeThatIsOver(_ code: PendingAppleAuthContext, _ read: [AccountDTO]) {
        func waits(_ accounts: [AccountDTO]) -> Bool { accounts.contains { code.isFor($0.appleId) && $0.status == "requires_2fa" } }
        if waits(accounts), !waits(read) { endCode(for: code.appleId) }
    }

    /// Not while something goes on with it. That would come back with an answer about an account that is gone.
    func deleteAppleAccount(_ accountId: String) async {
        guard goingOn(with: accounts.first { $0.id == accountId }?.appleId) == nil else { return }
        guard let identity = currentPairingIdentity() else {
            _ = requirePairing(for: "remove an Apple Account")
            return
        }
        guard await requireCurrentHostAuthority(for: "remove an Apple Account", identity: identity) != nil else { return }

        errorMessage = nil

        let turn = UUID()
        busy.insert(turn)
        defer { busy.remove(turn) }

        do {
            let removedAppleId = accounts.first { $0.id == accountId }?.appleId
            try await api.deleteAppleAccount(
                baseURL: identity.baseURL,
                token: identity.token,
                accountId: accountId
            )
            guard isCurrentPairingIdentity(identity) else { return }
            readings.accounts.change { $0.removeAll { $0.id == accountId } }
            // Somebody may have chosen another one while this was on its way.
            let removedPrimarySigningIdentity = primarySigningAccountId == accountId
            if removedPrimarySigningIdentity {
                primarySigningAccountId = ""
            }
            if selectedAccountId == accountId {
                selectedAccountId = ""
            }
            if let removedAppleId { endCode(for: removedAppleId) }
            await refreshAll(pairingIdentity: identity)
            guard isCurrentPairingIdentity(identity) else { return }
            if removedPrimarySigningIdentity {
                if let fallback = primaryActiveSigningAccount {
                    toastMessage = "Apple Account removed. New installs use \(fallback.appleId) now"
                } else {
                    toastMessage = "Apple Account removed"
                }
            } else {
                toastMessage = "Apple Account removed"
            }
        } catch {
            guard isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
            errorMessage = error.localizedDescription
            // It may be gone all the same.
            if !error.isRefusal { _ = await readAccounts(for: identity) }
        }
    }
}

private extension Error {
    /// It says that only a new sign-in helps, or that there is a lock. After `APPLE_END_UNKNOWN` nobody knows whether there
    /// is one, which needs the same from its owner.
    var givesWayToALock: Bool {
        guard case .appleRefused(let refusal)? = self as? HelperAPIError else { return false }
        return refusal.isOver || ["APPLE_AUTH_ACCOUNT_LOCKED", "APPLE_END_UNKNOWN"].contains(refusal.code)
    }

    /// The connection broke off, or there was none. Nobody knows whether the computer has done it. It may still be at it.
    var isSilence: Bool { self is URLError && !isCancellation }
    /// Somebody did not want to wait any more. That says nothing about the computer, and nobody has to read it.
    var isCancellation: Bool { self is CancellationError || (self as? URLError)?.code == .cancelled }
}
