import Foundation
import SwiftUI

// MARK: - Apple Account Authentication

extension HelperViewModel {

    func signInAppleAccount(appleId: String, password: String) async {
        guard let identity = currentPairingIdentity() else {
            errorMessage = "Pair with your computer before you add an Apple Account"
            return
        }

        let normalizedAppleId = appleId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalizedAppleId.isEmpty, !password.isEmpty else {
            errorMessage = "Enter your Apple Account and its password"
            return
        }
        guard await requireCurrentHostAuthority(for: "add an Apple Account", identity: identity) != nil else { return }

        errorMessage = nil

        isLoading = true
        defer {
            if isCurrentPairingIdentity(identity) {
                isLoading = false
            }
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
                pendingAppleAuth = PendingAppleAuthContext(
                    mode: .signIn,
                    appleId: normalizedAppleId,
                    password: password,
                    accountId: nil
                ).updated(with: response)
                pendingAppleAuthIdentity = identity
                return
            }

            guard let account = response.account else {
                errorMessage = "Apple's answer could not be read. Try again"
                return
            }

            finishAppleSignIn(account)
            await refreshAll(pairingIdentity: identity)
        } catch {
            guard isCurrentPairingIdentity(identity) else { return }
            errorMessage = error.localizedDescription
        }
    }

    func reauthenticateAppleAccount(accountId: String) async {
        guard let identity = currentPairingIdentity() else {
            _ = requirePairing(for: "sign in to Apple again")
            return
        }
        guard await requireCurrentHostAuthority(for: "sign in to Apple again", identity: identity) != nil else { return }
        guard let account = accounts.first(where: { $0.id == accountId }) else {
            errorMessage = "This Apple Account is no longer in SideLink"
            return
        }

        errorMessage = nil

        isLoading = true
        defer {
            if isCurrentPairingIdentity(identity) {
                isLoading = false
            }
        }

        do {
            let response = try await api.reauthenticateAppleAccount(
                baseURL: identity.baseURL,
                token: identity.token,
                accountId: accountId
            )
            guard isCurrentPairingIdentity(identity) else { return }

            if response.requires2FA == true {
                pendingAppleAuth = PendingAppleAuthContext(
                    mode: .reauth,
                    appleId: account.appleId,
                    password: "",
                    accountId: accountId
                ).updated(with: response)
                pendingAppleAuthIdentity = identity
                return
            }

            finishAppleSignIn(response.account ?? account)
            await refreshAll(pairingIdentity: identity)
        } catch {
            guard isCurrentPairingIdentity(identity) else { return }
            errorMessage = error.localizedDescription
        }
    }

    func submitPendingAppleAccount2FA(code: String) async {
        guard let pendingAppleAuth,
              let identity = pendingAppleAuthIdentity,
              isCurrentPairingIdentity(identity)
        else {
            self.pendingAppleAuth = nil
            pendingAppleAuthIdentity = nil
            errorMessage = "Apple is not waiting for a code"
            return
        }
        guard await requireCurrentHostAuthority(for: "enter a code from Apple", identity: identity) != nil,
              isCurrentPairingIdentity(identity)
        else { return }

        errorMessage = nil

        let trimmedCode = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmedCode.count == 6, trimmedCode.allSatisfy(\.isNumber) else {
            errorMessage = "Enter the 6-digit code from Apple"
            return
        }

        isLoading = true
        defer {
            if isCurrentPairingIdentity(identity) {
                isLoading = false
            }
        }

        do {
            let account: AccountDTO
            switch pendingAppleAuth.mode {
            case .signIn:
                account = try await api.submitAppleAccount2FA(
                    baseURL: identity.baseURL,
                    token: identity.token,
                    appleId: pendingAppleAuth.appleId,
                    password: pendingAppleAuth.password,
                    code: trimmedCode
                )
            case .reauth:
                guard let accountId = pendingAppleAuth.accountId else {
                    errorMessage = "SideLink lost track of this sign-in. Sign in again"
                    return
                }
                account = try await api.submitAppleAccountReauth2FA(
                    baseURL: identity.baseURL,
                    token: identity.token,
                    accountId: accountId,
                    code: trimmedCode
                )
            }
            guard isCurrentPairingIdentity(identity),
                  pendingAppleAuthIdentity == identity
            else { return }

            finishAppleSignIn(account)
            await refreshAll(pairingIdentity: identity)
        } catch {
            guard isCurrentPairingIdentity(identity) else { return }
            showAppleCodeError(error)
        }
    }

    private func finishAppleSignIn(_ account: AccountDTO) {
        pendingAppleAuth = nil
        pendingAppleAuthIdentity = nil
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

    /// Another code by SMS to one of the phones, or without one the same way as before.
    func requestNewAppleCode(phoneId: Int? = nil) async {
        guard let pendingAppleAuth,
              let identity = pendingAppleAuthIdentity,
              await requireCurrentHostAuthority(for: "enter a code from Apple", identity: identity) != nil,
              isCurrentPairingIdentity(identity)
        else { return }

        errorMessage = nil

        isLoading = true
        defer {
            if isCurrentPairingIdentity(identity) {
                isLoading = false
            }
        }

        do {
            let request: HelperAppleAuthPayloadDTO?
            if let phoneId {
                request = try await api.requestAppleSMS(
                    baseURL: identity.baseURL,
                    token: identity.token,
                    appleId: pendingAppleAuth.appleId,
                    phoneId: phoneId
                )
            } else {
                request = try await api.requestNewAppleCode(
                    baseURL: identity.baseURL,
                    token: identity.token,
                    appleId: pendingAppleAuth.appleId
                )
            }
            guard isCurrentPairingIdentity(identity) else { return }
            if let request { self.pendingAppleAuth = self.pendingAppleAuth?.updated(with: request) }
            toastMessage = "Apple sent a new code"
        } catch {
            guard isCurrentPairingIdentity(identity) else { return }
            showAppleCodeError(error)
        }
    }

    /// A wrong code can be typed again. When the request itself is over, only a
    /// new sign-in helps, so the code field goes.
    private func showAppleCodeError(_ error: Error) {
        if case HelperAPIError.appleRefused(let refusal) = error {
            if refusal.isOver {
                pendingAppleAuth = nil
                pendingAppleAuthIdentity = nil
            } else if let request = refusal.request {
                pendingAppleAuth = pendingAppleAuth?.updated(with: request)
            }
        }
        errorMessage = error.localizedDescription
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
            pendingAppleAuth = nil
            pendingAppleAuthIdentity = nil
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
            guard isCurrentPairingIdentity(identity) else { return }
            errorMessage = error.localizedDescription
            // It may be gone all the same.
            if !error.isRefusal { _ = await readAccounts(for: identity) }
        }
    }
}
