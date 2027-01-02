import Foundation

extension HelperViewModel {
    /// Finds out first what goes with it. When that does not work nobody is asked, and nothing is removed.
    func askToRemove(_ account: AccountDTO) async {
        guard let identity = await requireCurrentHostAuthority(for: "remove an Apple Account") else { return }
        errorMessage = nil
        await whileBusy {
            do {
                let said = try await api.describeRemoval(baseURL: identity.baseURL, token: identity.token, accountId: account.id)
                guard isCurrentPairingIdentity(identity) else { return }
                if let said {
                    accountRemoval = AccountRemoval(account, said)
                } else {
                    toastMessage = "This Apple Account is no longer in SideLink"
                    _ = await readAccounts(for: identity)
                }
            } catch HelperAPIError.notFound {
                guard isCurrentPairingIdentity(identity) else { return }
                accountRemoval = AccountRemoval(unknownFor: account)
            } catch {
                guard isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
                errorMessage = "SideLink could not check which apps need this Apple Account, so nothing was removed. \(error.localizedDescription)"
            }
        }
    }
}
