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
        // Only the setting's own answer says how it is.
        case nil: return computer != .notReached && readings.config.current != nil ? .current : .lastKnown
        }
    }

    /// Why the switch cannot be used now. It can be used exactly when this is nil, so it never stays grey without a word.
    var automaticRenewalDoubt: (label: String, words: String)? {
        if computer == .tooOld {
            return ("Update needed", "SideLink on your computer is too old to change this from here. Change it there, or update it.")
        }
        let state = automaticRenewalState
        switch state {
        case .current: return nil
        case .commandSubmitting: return (state.label, "Waiting for your computer to change this.")
        case .commandAccepted: return (state.label, "Your computer got this. SideLink checks how it is now.")
        case .commandOutcomeUnknown: return (state.label, "Your computer may have changed this, but did not say so. Pull down to look again.")
        case .checking, .lastKnown:
            switch standing {
            case .notPaired: return (state.label, "Pair with your computer first.")
            case .asking: return (state.label, "SideLink asks your computer how this is now.")
            case .away: return (state.label, "SideLink cannot reach your computer. You can change this when it answers.")
            case .answers, .tooOld: return (state.label, "Your computer has not said how this is now. Pull down to look again.")
            }
        }
    }

    /// Changes the setting on the computer. What the phone shows only follows the computer's answer.
    func setAutomaticRenewal(_ isOn: Bool) async {
        guard automaticRenewalChange == nil,
              let identity = await requireCurrentHostAuthority(for: "change automatic renewal"),
              automaticRenewalChange == nil
        else { return }
        // The switch can show how it was before. So this looks first, and changes only what is still different.
        if readings.config.current == nil {
            _ = await readConfig(for: identity)
            guard isCurrentPairingIdentity(identity), automaticRenewalChange == nil else { return }
            guard let now = readings.config.current ?? nil else {
                errorMessage = "SideLink could not check how this is now, so nothing was changed. Try again."
                return
            }
            if now.schedulerEnabled == isOn { return }
        }

        automaticRenewalChange = .submitting
        automaticRenewalRefusal = nil
        errorMessage = nil
        do {
            _ = try await api.setAutomaticRenewal(baseURL: identity.baseURL, token: identity.token, isOn: isOn)
            guard isCurrentPairingIdentity(identity) else { return }
            automaticRenewalChange = .accepted
        } catch HelperAPIError.commandRejected(let statusCode, _, let message) where statusCode != 408 {
            guard isCurrentPairingIdentity(identity) else { return }
            automaticRenewalChange = nil
            // Then the computer is too old, and the card says so.
            if statusCode != 404 { automaticRenewalRefusal = message }
            return
        } catch HelperAPIError.notSent {
            guard isCurrentPairingIdentity(identity) else { return }
            automaticRenewalChange = nil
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
        let end = await read(\.config, for: identity, tellsOfComputer: true) { try await api.fetchConfig(baseURL: identity.baseURL, token: identity.token) }
        if automaticRenewalChange != .submitting, end == .arrived, let config {
            // Also when the connection was lost after it was asked for. Then it may be out of date, and is not in doubt.
            automaticRenewalChange = nil
            automaticRenewalRefusal = nil
            LastKnownAutomaticRenewal.save(config.schedulerEnabled, pairingIdentityID: identity.id)
        } else if automaticRenewalChange == .accepted, !readings.config.isUnderWay {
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

    /// Somebody may have signed in on the computer since the last look. So this looks before anybody has to sign in.
    func stillNeedsSignIn(_ install: InstalledAppDTO) async -> Bool {
        errorMessage = nil
        guard let identity = currentPairingIdentity() else { return requirePairing(for: "sign in") }
        // What this look has seen itself. That another one failed that began later says nothing about it.
        var seen: [AutoRefreshStateDTO]?
        let end = await readRenewals(for: identity) { seen = $0 }
        guard isCurrentPairingIdentity(identity), !Task.isCancelled else { return false }
        guard let seen else {
            errorMessage = "SideLink could not check whether you still have to sign in. \(end.problem ?? "Try again.")"
            return false
        }
        if [seen, readings.renewals.current ?? []].contains(where: { $0.state(of: install)?.stop == .signIn }) { return true }
        toastMessage = "You are signed in again already. Renew the app now."
        return false
    }

    func readRenewals(for identity: PairingIdentity, seen: ([AutoRefreshStateDTO]) -> Void = { _ in }) async -> ReadEnd {
        await read(\.renewals, for: identity) {
            let states = try await api.listAutoRefreshStates(baseURL: identity.baseURL, token: identity.token)
            seen(states)
            return states
        }
    }
}
