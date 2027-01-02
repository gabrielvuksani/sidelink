import Foundation
import SwiftUI

// MARK: - Apple Account Authentication

extension HelperViewModel {

    // MARK: One code for each account

    /// The code that is open for this account.
    func appleCode(for appleId: String) -> PendingAppleAuthContext? {
        appleCodes.first { $0.isFor(appleId) }
    }

    /// It takes the place of an older one for the same account, and of no other.
    func openAppleCode(_ code: PendingAppleAuthContext) {
        appleSignInProblems[code.id] = nil
        if let place = appleCodes.firstIndex(where: { $0.id == code.id }) { appleCodes[place] = code } else { appleCodes.append(code) }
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
        return appleCode(for: appleId)?.error ?? appleSignInProblems[PendingAppleAuthContext.key(of: appleId)]
    }

    /// The sheet of this account says it, and so does the screen behind, for when no sheet is there.
    private func say(_ words: String?, about appleId: String) {
        if let place = appleCodes.firstIndex(where: { $0.isFor(appleId) }) {
            appleCodes[place].error = words
        } else {
            appleSignInProblems[PendingAppleAuthContext.key(of: appleId)] = words
        }
        errorMessage = words
    }

    /// For every request about an account. When the computer does not know this phone any more, that is the end of all of them.
    private func hear(_ error: Error, about appleId: String, pairingIdentity identity: PairingIdentity) {
        guard isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
        say(error.localizedDescription, about: appleId)
    }

    // MARK: Signing in

    func signInAppleAccount(appleId: String, password: String) async {
        let normalizedAppleId = appleId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let identity = currentPairingIdentity() else {
            say("Pair with your computer before you add an Apple Account", about: normalizedAppleId)
            return
        }
        guard !normalizedAppleId.isEmpty, !password.isEmpty else {
            say("Enter your Apple Account and its password", about: normalizedAppleId)
            return
        }

        say(nil, about: normalizedAppleId)
        let turn = UUID()
        busy.insert(turn)
        defer { busy.remove(turn) }
        guard await requireCurrentHostAuthority(for: "add an Apple Account", identity: identity) != nil else {
            say(errorMessage, about: normalizedAppleId)
            return
        }

        do {
            let response = try await api.signInAppleAccount(
                baseURL: identity.baseURL,
                token: identity.token,
                appleId: normalizedAppleId,
                password: password
            )
            guard isCurrentPairingIdentity(identity) else { return }

            if response.requires2FA == true {
                openAppleCode(PendingAppleAuthContext(
                    mode: .signIn,
                    appleId: normalizedAppleId,
                    password: password,
                    accountId: nil,
                    pairing: identity
                ).updated(with: response))
                return
            }

            guard let account = response.account else {
                say("Apple's answer could not be read. Try again", about: normalizedAppleId)
                return
            }

            finishAppleSignIn(account)
            await refreshAll(pairingIdentity: identity)
        } catch {
            hear(error, about: normalizedAppleId, pairingIdentity: identity)
        }
    }

    /// `onlyOpensCode` sends no password. When the code is over, signing in again is a press of its own.
    func reauthenticateAppleAccount(accountId: String, onlyOpensCode: Bool = false) async {
        guard let identity = currentPairingIdentity() else {
            _ = requirePairing(for: "sign in to Apple again")
            return
        }
        guard let account = accounts.first(where: { $0.id == accountId }) else {
            errorMessage = "This Apple Account is no longer in SideLink"
            return
        }

        say(nil, about: account.appleId)
        let turn = UUID()
        busy.insert(turn)
        defer { busy.remove(turn) }
        guard await requireCurrentHostAuthority(for: "sign in to Apple again", identity: identity) != nil else {
            say(errorMessage, about: account.appleId)
            return
        }

        do {
            let response = onlyOpensCode
                ? try await api.appleCodeRequest(baseURL: identity.baseURL, token: identity.token, accountId: accountId)
                : try await api.reauthenticateAppleAccount(baseURL: identity.baseURL, token: identity.token, accountId: accountId)
            guard isCurrentPairingIdentity(identity) else { return }

            guard let response else {
                endCode(for: account.appleId)
                await refreshAll(pairingIdentity: identity)
                // Somebody can have signed in since the list was read, and then nobody has to start over.
                if isCurrentPairingIdentity(identity), accounts.first(where: { $0.id == accountId })?.status != "active" {
                    say(Self.appleCodeIsOver, about: account.appleId)
                }
                return
            }
            if response.requires2FA == true {
                openAppleCode(PendingAppleAuthContext(
                    mode: .reauth,
                    appleId: account.appleId,
                    password: "",
                    accountId: accountId,
                    pairing: identity
                ).updated(with: response))
                return
            }

            finishAppleSignIn(response.account ?? account)
            await refreshAll(pairingIdentity: identity)
        } catch {
            hear(error, about: account.appleId, pairingIdentity: identity)
        }
    }

    private func finishAppleSignIn(_ account: AccountDTO) {
        endCode(for: account.appleId)
        appleSignInProblems[PendingAppleAuthContext.key(of: account.appleId)] = nil
        // The whole list comes later, and new installs take only an account that is signed in.
        let place = accounts.firstIndex { $0.id == account.id }
        if let place { accounts[place] = account } else { accounts.append(account) }
        let isFirst = primarySigningAccountId.isEmpty && account.status == "active"
        if isFirst { setPrimarySigningAccount(account.id, showConfirmation: false) }
        if place == nil {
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

    /// From the press on, before anything waits, nothing else can be sent for this code. Gives back the code as it was on
    /// the screen, or nothing when something is on its way already, or when another code has come meanwhile.
    private func begin(_ kind: PendingAppleAuthContext.Work.Kind, for appleId: String) async -> (code: PendingAppleAuthContext, work: PendingAppleAuthContext.Work, identity: PairingIdentity)? {
        guard let code = appleCode(for: appleId), let identity = code.pairing, isCurrentPairingIdentity(identity) else {
            endCode(for: appleId)
            say("Apple is not waiting for a code", about: appleId)
            return nil
        }
        guard code.work == nil else { return nil }
        let work = PendingAppleAuthContext.Work(kind)
        change(code) {
            $0.work = work
            $0.error = nil
            $0.news = nil
        }
        errorMessage = nil
        let isReady = await requireCurrentHostAuthority(for: "enter a code from Apple", identity: identity) != nil
        guard isReady, let now = appleCode(for: appleId), now.work == work, now.code == code.code else {
            if !isReady, isCurrentPairingIdentity(identity) { change(code) { $0.error = errorMessage } }
            end(work, for: appleId)
            return nil
        }
        return (code, work, identity)
    }

    private func end(_ work: PendingAppleAuthContext.Work, for appleId: String) {
        guard let place = appleCodes.firstIndex(where: { $0.isFor(appleId) && $0.work == work }) else { return }
        appleCodes[place].work = nil
    }

    func submitAppleCode(_ typed: String, for appleId: String) async {
        let trimmedCode = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmedCode.count == 6, trimmedCode.allSatisfy(\.isNumber) else {
            say("Enter the 6-digit code from Apple", about: appleId)
            return
        }
        guard let (code, work, identity) = await begin(.checksCode, for: appleId) else { return }
        defer { end(work, for: appleId) }

        do {
            let account: AccountDTO
            switch code.mode {
            case .signIn:
                account = try await api.submitAppleAccount2FA(
                    baseURL: identity.baseURL,
                    token: identity.token,
                    appleId: code.appleId,
                    password: code.password,
                    code: trimmedCode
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
                    code: trimmedCode
                )
            }
            guard isCurrentPairingIdentity(identity) else { return }

            finishAppleSignIn(account)
            await refreshAll(pairingIdentity: identity)
        } catch {
            await hearRefusal(error, about: code, pairingIdentity: identity)
        }
    }

    /// Another code by SMS to one of the phones, or without one the same way as before.
    func requestNewAppleCode(for appleId: String, phoneId: Int? = nil) async {
        guard let (code, work, identity) = await begin(.asksForCode, for: appleId) else { return }
        defer { end(work, for: appleId) }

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
            await hearRefusal(error, about: code, pairingIdentity: identity)
        }
    }

    /// A wrong code can be typed again. When the request itself is over, only a new sign-in helps, so the code field
    /// goes. Before anybody is told to start over, this asks what became of the request.
    private func hearRefusal(_ error: Error, about code: PendingAppleAuthContext, pairingIdentity identity: PairingIdentity) async {
        guard isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
        let words = error.localizedDescription
        var request: HelperAppleAuthPayloadDTO?
        if case HelperAPIError.appleRefused(let refusal) = error {
            if refusal.isOver {
                await checkAppleCode(for: code.appleId, because: words, isAnswer: true)
                // A computer that does not know the question. Its refusal says enough.
                if isOpen(code) {
                    endCode(for: code.appleId)
                    say(words, about: code.appleId)
                }
                return
            }
            request = refusal.request
        }
        let isStillOpen = change(code) {
            if let request { $0 = $0.updated(with: request) }
            $0.error = words
        }
        if isStillOpen { errorMessage = words }
    }

    // MARK: What became of a code

    static let appleCodeIsOver = "That code is no longer valid. Sign in again to get a new one."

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
    /// when only the last check keeps it open. `words` say why it is over, when a refusal has just said more than that.
    @discardableResult
    func checkAppleCode(for appleId: String, because words: String = HelperViewModel.appleCodeIsOver, isAnswer: Bool = false) async -> Int? {
        guard let pending = appleCode(for: appleId), let id = pending.requestId, let identity = pending.pairing, isCurrentPairingIdentity(identity) else { return nil }
        /// An answer can be older than what is here by now, and the answer to a code that is on its way says more.
        func isStillAboutThis() -> Bool {
            guard isCurrentPairingIdentity(identity), let now = appleCode(for: appleId), now.code == pending.code else { return false }
            return isAnswer || now.work?.kind != .checksCode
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

            var account: AccountDTO?
            if state.isSignedIn {
                let read = try await api.listAccounts(baseURL: identity.baseURL, token: identity.token)
                guard isStillAboutThis() else { return nil }
                account = read.first { pending.isFor($0.appleId) }
            }
            if let account {
                // Somebody has entered it elsewhere. That ends like a sign-in on this phone.
                errorMessage = nil
                finishAppleSignIn(account)
                // On its own, because the end of the code also ends the task that looked.
                Task { await refreshAllSilently(pairingIdentity: identity) }
            } else {
                endCode(for: appleId)
                say(words, about: appleId)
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

    func deleteAppleAccount(_ accountId: String) async {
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
