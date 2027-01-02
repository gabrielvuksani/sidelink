import Foundation

/// What the computer last said about its setting for automatic renewal. It only stands in while the
/// computer cannot be reached. The setting itself is on the computer.
struct LastKnownAutomaticRenewal: Codable {
    static let key = "automaticRenewalLastKnown"

    let pairingIdentityID: String
    let isOn: Bool

    static func load(pairingIdentityID: String) -> Bool? {
        guard let data = UserDefaults.standard.data(forKey: key),
              let known = try? JSONDecoder().decode(Self.self, from: data),
              known.pairingIdentityID == pairingIdentityID
        else { return nil }
        return known.isOn
    }

    static func save(_ isOn: Bool, pairingIdentityID: String) {
        guard let data = try? JSONEncoder().encode(Self(pairingIdentityID: pairingIdentityID, isOn: isOn)) else { return }
        UserDefaults.standard.set(data, forKey: key)
    }
}

// MARK: - The computer's setting for automatic renewal

extension HelperViewModel {
    /// Nil until the computer has said it once.
    var automaticRenewal: Bool? {
        config?.schedulerEnabled ?? currentPairingIdentity().flatMap { LastKnownAutomaticRenewal.load(pairingIdentityID: $0.id) }
    }

    var automaticRenewalState: ActivityReceiptAuthorityState {
        switch automaticRenewalChange {
        case .submitting: return .commandSubmitting
        case .accepted: return .commandAccepted
        case .outcomeUnknown: return .commandOutcomeUnknown
        case nil: return hostReachable ? .current : .lastKnown
        }
    }

    /// Changes the setting on the computer. What the phone shows only follows the computer's answer.
    func setAutomaticRenewal(_ isOn: Bool) async {
        guard automaticRenewalChange == nil,
              let identity = await requireCurrentHostAuthority(for: "change automatic renewal"),
              automaticRenewalChange == nil
        else { return }

        automaticRenewalChange = .submitting
        automaticRenewalRefusal = nil
        errorMessage = nil
        do {
            _ = try await api.setAutomaticRenewal(baseURL: identity.baseURL, token: identity.token, isOn: isOn)
            guard isCurrentPairingIdentity(identity) else { return }
            automaticRenewalChange = .accepted
        } catch HelperAPIError.commandRejected(let statusCode, _, let message) where statusCode != 408 {
            guard isCurrentPairingIdentity(identity) else { return }
            readings.config.startAgain()
            automaticRenewalChange = nil
            automaticRenewalRefusal = statusCode == 404
                ? "SideLink on your computer is too old to change this from here. Change it there, or update it."
                : message
            return
        } catch HelperAPIError.unauthorized {
            losePairingAuthority(pairingIdentity: identity, message: "Pair again to change automatic renewal.")
            return
        } catch {
            guard isCurrentPairingIdentity(identity) else { return }
            // It may have arrived. Looking is safe, sending it again is up to the person.
            automaticRenewalChange = .outcomeUnknown
        }
        // Somebody may have changed it on the computer since then, so only a look from now on says how it is.
        readings.config.startAgain()
        _ = await readConfig(for: identity)
    }

    /// The setting is only known from a look that began after the last change had its end. An earlier one neither
    /// settles a change in doubt nor is it kept.
    func readConfig(for identity: PairingIdentity) async -> ReadEnd {
        let end = await read(\.config, for: identity) { try await api.fetchConfig(baseURL: identity.baseURL, token: identity.token) }
        if end == .arrived, automaticRenewalChange != .submitting, let config {
            automaticRenewalChange = nil
            automaticRenewalRefusal = nil
            LastKnownAutomaticRenewal.save(config.schedulerEnabled, pairingIdentityID: identity.id)
        } else if end.problem != nil, automaticRenewalChange == .accepted {
            automaticRenewalChange = .outcomeUnknown
        }
        return end
    }

    /// For what somebody should do next. A wait from before may be over by now, so after a failed look it does not count.
    func renewalState(of install: InstalledAppDTO) -> AutoRefreshStateDTO? {
        var state = autoRefreshStates.state(of: install)
        if readings.renewals.state.problem != nil {
            state?.waitsFor = nil
            state?.nextStep = nil
        }
        return state
    }

    /// What holds the renewal of this app up and only its owner can end.
    func stop(of install: InstalledAppDTO) -> RenewalStop? {
        install.renewalStop ?? renewalState(of: install)?.stop
    }

    /// What its owner has to do about that, with the way there. Some things about an account can only be said on the computer.
    func whatToDo(_ install: InstalledAppDTO) -> String? {
        guard let stop = stop(of: install) else { return nil }
        if stop == .signIn, let account = account(of: install), account.signInWay == .onComputer { return account.whyItWaits }
        return install.renewalWords(renewalState(of: install))
    }

    func account(of install: InstalledAppDTO) -> AccountDTO? {
        accounts.first { $0.id == install.accountId }
    }

    /// Somebody may have signed in on the computer since the last look. So this looks before anybody has to sign in.
    func stillNeedsSignIn(_ install: InstalledAppDTO) async -> Bool {
        errorMessage = nil
        guard let identity = currentPairingIdentity() else { return requirePairing(for: "sign in") }
        if let problem = await readRenewals(for: identity).problem {
            errorMessage = "SideLink could not check whether you still have to sign in. \(problem)"
            return false
        }
        guard isCurrentPairingIdentity(identity) else { return false }
        if stop(of: install) == .signIn { return true }
        toastMessage = whatToDo(install) ?? "You are signed in again already. Renew the app now."
        return false
    }

    func readRenewals(for identity: PairingIdentity) async -> ReadEnd {
        await read(\.renewals, for: identity) { try await api.listAutoRefreshStates(baseURL: identity.baseURL, token: identity.token) }
    }
}
