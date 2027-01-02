import Foundation
import SwiftUI
import UIKit
import XCTest
@testable import SidelinkHelper

/// Renders real helper screens with synthetic host data and writes PNG evidence.
///
/// This class is excluded from the regular XCTest step and runs only in the
/// dedicated native-verify capture step, which passes the output directory as
/// `TEST_RUNNER_SIDELINK_CAPTURE_DIR` (visible here as `SIDELINK_CAPTURE_DIR`).
/// Every host response is served in-process by `CaptureFixtureHost`; nothing
/// reaches the network and pairing credentials stay in the injected store.
@MainActor
final class NativeScreenCaptureTests: XCTestCase {
    private static let captureDirectoryVariable = "SIDELINK_CAPTURE_DIR"
    private static let maximumCaptureHeight: CGFloat = 6_000
    private static let maximumScreens = 60
    private static let minimumPNGBytes = 25_000

    private enum Extent {
        case firstScreen
        /// The whole page in one tall window. Only for short lists: iOS does not draw a list in a very tall window.
        case tallWindow
        /// One picture per screen, scrolled from top to bottom.
        case everyScreen
    }

    func testCapture01OnboardingFirstRunUnpaired() async throws {
        let output = try captureDirectory()
        let session = CaptureSession(routes: [:])
        defer { session.tearDown() }

        for step in OnboardingView.Step.allCases {
            for appearance in CaptureAppearance.standard {
                try await capture(
                    "onboarding-\(step.rawValue + 1)-\(step.title.lowercased())",
                    appearance: appearance,
                    into: output,
                    extent: .everyScreen,
                    screen: AnyView(
                        OnboardingView(
                            model: session.model,
                            permissions: PermissionCoordinator.shared,
                            completed: .constant(false),
                            step: step
                        )
                    )
                )
            }
        }
    }

    func testCapture02TodayRenewalStates() async throws {
        let output = try captureDirectory()

        for scenario in TodayCaptureScenario.allCases {
            let now = Date()
            let todayEnvelope = try CaptureFixture.envelope(scenario.snapshot(now: now))
            let session = CaptureSession(routes: ["/api/helper/today": todayEnvelope])
            defer { session.tearDown() }
            try session.pair()
            try session.applyPairedHostState(now: now)
            if scenario == .legacyRepair {
                try session.applyInstalledState(now: now)
            }
            if scenario == .certificateEnded {
                try session.applyInstalledState(now: now, trailLog: .certificateEnded)
            }
            if scenario == .waiting {
                try session.applyInstalledState(now: now, trailLog: .waits)
            }

            let refreshed = await session.model.refreshDailyOperations()
            XCTAssertTrue(refreshed, "The \(scenario.slug) Today fixture must decode through the real API client")
            XCTAssertFalse(session.model.dailyOperationsAreStale, "The \(scenario.slug) Today fixture must be current")

            let screen = AnyView(TodayTab(model: session.model, onNavigate: { _ in }))
            let name = "today-\(scenario.slug)"
            for appearance in CaptureAppearance.standard {
                try await capture(name, appearance: appearance, into: output, screen: screen)
            }
            try await capture(name, appearance: .light, into: output, extent: .tallWindow, screen: screen)
        }
    }

    func testCapture03InstalledApps() async throws {
        let output = try captureDirectory()
        let now = Date()
        let states: [(name: String, trailLog: TrailLogState, appearances: [CaptureAppearance])] = [
            ("installed-legacy-repair", .needsReview, CaptureAppearance.standard),
            ("installed-file-missing", .fileMissing, [.light]),
            ("installed-due", .due, CaptureAppearance.standard),
            ("installed-certificate-ended", .certificateEnded, CaptureAppearance.standard),
            ("installed-build-only", .buildOnly, [.light]),
        ]
        for state in states {
            let session = CaptureSession(routes: [:])
            defer { session.tearDown() }
            try session.pair()

            // InstalledTab refreshes from the host on appear. The fixture host
            // answers that refresh with 404s, so the fixture state is re-applied
            // after the view settles to capture the populated surface.
            let apply: @MainActor () throws -> Void = {
                try session.applyPairedHostState(now: now)
                try session.applyInstalledState(now: now, trailLog: state.trailLog)
            }
            try apply()
            let screen = AnyView(InstalledTab(model: session.model))
            for appearance in state.appearances {
                try await capture(state.name, appearance: appearance, into: output, extent: .everyScreen, reapply: apply, screen: screen)
            }
        }
    }

    /// One card alone, because it lies below the first screen of the tab.
    func testCapture10InstalledCards() async throws {
        let output = try captureDirectory()
        let now = Date()
        for (name, trailLog) in [("card-certificate-ended", TrailLogState.certificateEnded), ("card-needs-certificate", .needsCertificate), ("card-needs-unlock", .needsUnlock), ("card-needs-sign-in", .needsSignIn), ("card-needs-sign-in-later", .needsSignInLater), ("card-pauses-before-sign-in", .pausesBeforeSignIn), ("card-waits", .waits), ("card-failed-and-waits", .failedAndWaits), ("card-build-only", .buildOnly), ("card-due", .due)] {
            let session = CaptureSession(routes: [:])
            defer { session.tearDown() }
            try session.pair()
            try session.applyPairedHostState(now: now)
            try session.applyInstalledState(now: now, trailLog: trailLog)
            let install = try XCTUnwrap(session.model.installedApps.first)
            let tab = InstalledTab(model: session.model)
            let screen = AnyView(ScrollView { VStack { tab.installedAppCard(install); tab.quotaBoard }.padding(16) }.background(Color(uiColor: .systemGroupedBackground)))
            for appearance in CaptureAppearance.standard {
                try await capture(name, appearance: appearance, into: output, screen: screen)
            }
        }
    }

    func testCapture11InstallThatAppleMayRefuse() async throws {
        let output = try captureDirectory()
        let now = Date()
        let session = CaptureSession(routes: [:])
        defer { session.tearDown() }
        try session.pair()
        let apply: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            try session.applyInstalledState(now: now, trailLog: .due)
            var third = CaptureFixture.installedApps(now: now, trailLog: .due)[0]
            third["id"] = "installed-third"
            third["bundleId"] = "com.example.third"
            third["originalBundleId"] = "com.example.third"
            session.model.installedApps += try CaptureFixture.decode([InstalledAppDTO].self, from: [third])
        }
        try apply()
        var file = CaptureFixture.ipas(now: now)[0]
        file["id"] = "ipa-new"
        file["bundleName"] = "Pocket Ledger"
        file["bundleId"] = "com.example.pocketledger"
        let ipa = try CaptureFixture.decode(IpaArtifactDTO.self, from: file)
        let screen = AnyView(NavigationStack { AppDetailView(model: session.model, ipa: ipa) })
        for appearance in CaptureAppearance.standard {
            try await capture("install-free-limit", appearance: appearance, into: output, extent: .everyScreen, reapply: apply, screen: screen)
        }
    }

    func testCapture04InstallProgressRunningAndFailed() async throws {
        let output = try captureDirectory()
        let now = Date()
        let running = try CaptureFixture.decode(
            InstallJobDetailDTO.self,
            from: CaptureFixture.runningRefreshJob(now: now)
        )
        let runningLogs = try CaptureFixture.decode(
            [InstallJobLogDTO].self,
            from: CaptureFixture.runningRefreshLogs(now: now)
        )
        let failed = try CaptureFixture.decode(
            InstallJobDetailDTO.self,
            from: CaptureFixture.failedRefreshJob(now: now)
        )
        let failedLogs = try CaptureFixture.decode(
            [InstallJobLogDTO].self,
            from: CaptureFixture.failedRefreshLogs(now: now)
        )

        for appearance in CaptureAppearance.standard {
            try await capture(
                "install-progress-running",
                appearance: appearance,
                into: output,
                screen: AnyView(InstallConsoleCaptureScreen(job: running, logs: runningLogs))
            )
            try await capture(
                "install-progress-failed",
                appearance: appearance,
                into: output,
                screen: AnyView(InstallConsoleCaptureScreen(job: failed, logs: failedLogs))
            )
        }
    }

    func testCapture05ActivityMixedReceipts() async throws {
        let output = try captureDirectory()
        let now = Date()
        // ActivityView loads receipts on appear; the fixture host serves them
        // so the real list decode and authority publication paths run.
        let jobsEnvelope = try CaptureFixture.envelope(CaptureFixture.activityJobs(now: now))
        let session = CaptureSession(routes: ["/api/helper/jobs": jobsEnvelope])
        defer { session.tearDown() }
        try session.pair()
        try session.applyPairedHostState(now: now)

        let screen = AnyView(NavigationStack { ActivityView(model: session.model) })
        for appearance in CaptureAppearance.standard {
            try await capture("activity-mixed", appearance: appearance, into: output, screen: screen)
        }
        try await capture("activity-mixed", appearance: .light, into: output, extent: .tallWindow, screen: screen)

        XCTAssertEqual(session.model.operationJobsById.count, 5, "Activity must load every fixture receipt")
        XCTAssertTrue(session.model.hasCurrentActivitySnapshot, "Activity receipts must be host-current")
    }

    func testCapture06SettingsPairedAndUnpaired() async throws {
        let output = try captureDirectory()
        let now = Date()

        let paired = CaptureSession(routes: [:])
        defer { paired.tearDown() }
        try paired.pair()
        try paired.applyPairedHostState(now: now)
        paired.model.sseConnected = true
        let pairedScreen = AnyView(SettingsTab(model: paired.model, permissions: PermissionCoordinator.shared))
        for appearance in CaptureAppearance.standard {
            try await capture("settings-paired", appearance: appearance, into: output, extent: .everyScreen, screen: pairedScreen)
        }

        let unpaired = CaptureSession(routes: [:])
        defer { unpaired.tearDown() }
        let unpairedScreen = AnyView(SettingsTab(model: unpaired.model, permissions: PermissionCoordinator.shared))
        for appearance in CaptureAppearance.standard {
            try await capture("settings-unpaired", appearance: appearance, into: output, extent: .everyScreen, screen: unpairedScreen)
        }
    }

    func testCapture12SettingsWithTwoPhones() async throws {
        let output = try captureDirectory()
        let now = Date()
        let session = CaptureSession(routes: [:])
        defer { session.tearDown() }
        try session.pair()
        let apply: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            var second = CaptureFixture.devices()[0]
            second["udid"] = "TEST-IPHONE-SIMULATED-0002"
            second["name"] = "Kitchen iPhone"
            session.model.devices += try CaptureFixture.decode([DeviceDTO].self, from: [second])
        }
        try apply()
        let screen = AnyView(SettingsTab(model: session.model, permissions: PermissionCoordinator.shared))
        for appearance in CaptureAppearance.standard {
            try await capture("settings-two-phones", appearance: appearance, into: output, extent: .everyScreen, reapply: apply, screen: screen)
        }
        let couldNotLook: @MainActor () throws -> Void = {
            try apply()
            session.model.markNotLoaded(.devices, because: "Your computer could not look for devices. On Windows it needs iTunes from Apple.")
        }
        for appearance in CaptureAppearance.standard {
            try await capture("settings-could-not-look", appearance: appearance, into: output, extent: .everyScreen, reapply: couldNotLook, screen: screen)
        }
    }

    func testCapture16SettingsWithAnAccountThatWaits() async throws {
        let output = try captureDirectory()
        let now = Date()
        let locked = CaptureFixture.accounts(now: now, status: "locked", waitsBecause: "Apple has locked this Apple Account. Unlock it at iforgot.apple.com, then wait about ten minutes.", needs: "unlock")
        let later = CaptureFixture.accounts(now: now, status: "unauthenticated", waitsBecause: "Apple did not take the last sign-in, because it got too many from your computer. You can sign in again after 2:05 PM.", needs: "sign-in", id: "account-second", appleId: "second@example.com")
        let refused = CaptureFixture.accounts(now: now, status: "session_expired", waitsBecause: "Apple refused the saved password. SideLink does not send it again.", needs: "password")
        let unread = CaptureFixture.accounts(now: now, status: "unauthenticated", waitsBecause: "SideLink can no longer read the saved password of this Apple Account. Enter it once more.", needs: "password")
        let states: [(name: String, accounts: [[String: Any]])] = [
            ("locked", locked),
            ("new-way", CaptureFixture.accounts(now: now, status: "unauthenticated", waitsBecause: "SideLink signs in to Apple in a new way. Apple asks for a new code once. Your apps and certificates stay.", needs: "sign-in")),
            ("password-refused", refused),
            ("password-not-read", unread),
            // Only one of them can be signed in to from here.
            ("locked-and-later", locked + later),
            ("signs-in", later),
            ("asks-for-the-code", later),
        ]
        for state in states {
            let session = CaptureSession(routes: [:])
            defer { session.tearDown() }
            try session.pair()
            let apply: @MainActor () throws -> Void = {
                try session.applyPairedHostState(now: now)
                session.model.accounts = try CaptureFixture.decode([AccountDTO].self, from: state.accounts)
                let goesOn = ["signs-in": AppleErrand.Kind.signsIn, "asks-for-the-code": .opensCode][state.name]
                session.model.appleErrands = goesOn.map { ["second@example.com": AppleErrand($0, for: "second@example.com")] } ?? [:]
            }
            try apply()
            let screen = AnyView(SettingsTab(model: session.model, permissions: PermissionCoordinator.shared))
            for appearance in CaptureAppearance.standard {
                try await capture("settings-account-\(state.name)", appearance: appearance, into: output, extent: .everyScreen, reapply: apply, screen: screen)
            }
            guard let account = session.model.accounts.first, account.signInWay == .form else { continue }
            // The second one has the answer to a press in it.
            let isRefused = state.name == "password-refused"
            let answered: @MainActor () throws -> Void = {
                try apply()
                if !isRefused { session.model.appleSignInProblems[PendingAppleAuthContext.key(of: account.appleId)] = account.whyItWaits }
            }
            for appearance in CaptureAppearance.standard {
                try await capture(isRefused ? "apple-sign-in-again" : "apple-sign-in-password-not-read", appearance: appearance, into: output, reapply: answered, screen: AnyView(AppleAccountSheet(model: session.model, mode: .signIn(to: account))))
            }
        }
    }

    /// A sign-in that was cut off, a code that is open and then over, and the question before such an account goes.
    func testCapture19WhatOnlyItsOwnerCanSettle() async throws {
        let output = try captureDirectory()
        let now = Date()
        let session = CaptureSession(routes: [:])
        defer { session.tearDown() }
        try session.pair()
        let cutOff = CaptureFixture.accounts(now: now, status: "unauthenticated", waitsBecause: "SideLink was cut off during the last sign-in and does not know what Apple said. Sign in at account.apple.com. If Apple says there that the account is locked, unlock it first. You can sign in again after 2:05 PM.", needs: "unlock")
        let waits = CaptureFixture.accounts(now: now, status: "requires_2fa", waitsBecause: "Apple wants a code.", needs: "code")
        let isOver = CaptureFixture.accounts(now: now, status: "unauthenticated", waitsBecause: "Nobody entered the code from Apple.", needs: "sign-in")
        let bySMS = "Enter the 6-digit code Apple sent by SMS to +1 (•••) •••-••34.", onDevices = "Enter the 6-digit code shown on your other Apple devices."
        func code(_ hint: String, for appleId: String = CaptureFixture.appleID, news: String? = nil, error: String? = nil) -> PendingAppleAuthContext {
            PendingAppleAuthContext(mode: .signIn, appleId: appleId, password: "", accountId: nil,
                                    trustedPhoneNumbers: [AppleTrustedPhoneNumberDTO(id: 1, numberWithDialCode: "+1 (•••) •••-••12"), AppleTrustedPhoneNumberDTO(id: 2, numberWithDialCode: "+1 (•••) •••-••34")],
                                    codeHint: hint, news: news, error: error)
        }
        func state(_ accounts: [[String: Any]], error: String? = nil, goesOn: AppleErrand.Kind? = nil, pending: PendingAppleAuthContext...) -> @MainActor () throws -> Void {
            {
                try session.applyPairedHostState(now: now)
                try session.applyInstalledState(now: now, trailLog: .needsSignInLater)
                session.model.accounts = try CaptureFixture.decode([AccountDTO].self, from: accounts)
                session.model.appleCodes = []
                session.model.appleSignInProblems = [:]
                session.model.appleErrands = goesOn.map { [PendingAppleAuthContext.key(of: CaptureFixture.appleID): AppleErrand($0, for: CaptureFixture.appleID)] } ?? [:]
                pending.forEach(session.model.open)
                if let error { session.model.appleSignInProblems[CaptureFixture.appleID.lowercased()] = error }
                session.model.wordsUntilALock = [CaptureFixture.appleID.lowercased(): HelperViewModel.noAnswerToSignIn]
            }
        }
        func goes(_ stays: String, and more: [String] = []) -> AccountRemovalDTO {
            AccountRemovalDTO(
                message: "Remove \(CaptureFixture.appleID)? The apps stay on your devices and work until they expire, but SideLink can no longer renew them. It deletes for good what is below, and signing in again does not bring it back.\(stays)",
                losses: ["The install settings of Trail Log on Test iPhone (…0001), which works until Friday, January 8"] + more + ["Everything in Activity that was done with this Apple Account", "Its saved password, certificates and App IDs in SideLink"]
            )
        }
        func settings() -> AnyView { AnyView(SettingsTab(model: session.model, permissions: PermissionCoordinator.shared)) }
        func installed() -> AnyView { AnyView(InstalledTab(model: session.model)) }
        func card() throws -> AnyView {
            let install = try XCTUnwrap(session.model.installedApps.first { $0.appName == "Trail Log" })
            return AnyView(ScrollView { InstalledTab(model: session.model).installedAppCard(install).padding(16) }.background(Color(uiColor: .systemGroupedBackground)))
        }
        let looks: [(name: String, extent: Extent, apply: @MainActor () throws -> Void, screen: @MainActor () throws -> AnyView)] = [
            ("settings-account-cut-off", .everyScreen, state(cutOff), settings),
            ("card-cut-off", .firstScreen, state(cutOff), card),
            ("settings-account-waits-for-code", .everyScreen, state(waits), settings),
            ("apple-code-over", .firstScreen, state(isOver, error: "That code is no longer valid. Sign in again to get a new one."), { AnyView(AppleAccountSheet(model: session.model, mode: .reauth(accountId: CaptureFixture.accountID, opensCode: true))) }),
            ("apple-code-over-new-account", .firstScreen, state([], error: "That code is no longer valid. Sign in again to get a new one."), { AnyView(AppleAccountSheet(model: session.model, mode: .add, typed: CaptureFixture.appleID)) }),
            ("apple-code-other-sign-in", .firstScreen, state([], error: "This code belongs to a newer sign-in with another password. Enter it where that one was started."), { AnyView(AppleAccountSheet(model: session.model, mode: .add, typed: CaptureFixture.appleID)) }),
            ("apple-sign-in-waits", .firstScreen, state([], goesOn: .signsIn), { AnyView(AppleAccountSheet(model: session.model, mode: .add, typed: CaptureFixture.appleID)) }),
            ("apple-sign-in-again-waits", .firstScreen, state(isOver, goesOn: .signsIn), { AnyView(AppleAccountSheet(model: session.model, mode: .reauth(accountId: CaptureFixture.accountID, opensCode: true))) }),
            ("apple-sign-in-went-on", .firstScreen, state(CaptureFixture.accounts(now: now)), { AnyView(AppleAccountSheet(model: session.model, mode: .add, typed: CaptureFixture.appleID, hasSignedIn: true)) }),
            ("apple-sign-in-again-went-on", .firstScreen, state(CaptureFixture.accounts(now: now)), { AnyView(AppleAccountSheet(model: session.model, mode: .reauth(accountId: CaptureFixture.accountID, opensCode: true), hasSignedIn: true)) }),
            ("apple-account-locked", .firstScreen, state(CaptureFixture.accounts(now: now, status: "locked", waitsBecause: "Apple has locked it.", needs: "unlock")), { AnyView(AppleAccountSheet(model: session.model, mode: .reauth(accountId: CaptureFixture.accountID, opensCode: true))) }),
            ("apple-account-locked-after-silence", .firstScreen, state(CaptureFixture.accounts(now: now, status: "locked", waitsBecause: "Apple has locked it.", needs: "unlock"), error: HelperViewModel.noAnswerToSignIn), { AnyView(AppleAccountSheet(model: session.model, mode: .form(session.model.accounts[0]))) }),
            ("apple-account-locked-with-message", .firstScreen, state(CaptureFixture.accounts(now: now, status: "locked", waitsBecause: "Apple has locked it.", needs: "unlock"), error: "SideLink could not check how things are on your computer. Nothing was changed."), { AnyView(AppleAccountSheet(model: session.model, mode: .form(session.model.accounts[0]))) }),
            ("apple-code-asks-again", .firstScreen, state([], goesOn: .opensCode, pending: code(onDevices)), { AnyView(AppleAccountSheet(model: session.model, mode: .add)) }),
            ("apple-code-not-asked", .firstScreen, state([], pending: code(onDevices, error: HelperViewModel.noAnswerToOpening)), { AnyView(AppleAccountSheet(model: session.model, mode: .add)) }),
            ("apple-form-while-it-checks", .firstScreen, state([], goesOn: .checksCode), { AnyView(AppleAccountSheet(model: session.model, mode: .add, typed: CaptureFixture.appleID)) }),
            ("apple-form-while-it-sends", .firstScreen, state([], goesOn: .sendsCode), { AnyView(AppleAccountSheet(model: session.model, mode: .add, typed: CaptureFixture.appleID)) }),
            ("apple-code-opens", .firstScreen, state(waits, goesOn: .opensCode), { AnyView(AppleAccountSheet(model: session.model, mode: .reauth(accountId: CaptureFixture.accountID, opensCode: true))) }),
            ("apple-sign-in-no-answer", .firstScreen, state([], error: HelperViewModel.noAnswerToSignIn), { AnyView(AppleAccountSheet(model: session.model, mode: .add, typed: CaptureFixture.appleID)) }),
            ("apple-sign-in-again-no-answer", .firstScreen, state(isOver, error: HelperViewModel.noAnswerToSignIn), { AnyView(AppleAccountSheet(model: session.model, mode: .reauth(accountId: CaptureFixture.accountID, opensCode: true))) }),
            ("apple-code-no-answer", .firstScreen, state([], pending: code(onDevices, error: HelperViewModel.noAnswerAboutCode)), { AnyView(AppleAccountSheet(model: session.model, mode: .add)) }),
            ("apple-code-sent-elsewhere", .firstScreen, state([], pending: code(bySMS, news: "Apple sent a new code.")), { AnyView(AppleAccountSheet(model: session.model, mode: .add)) }),
            ("apple-code-asked-again", .firstScreen, state([], pending: code(onDevices, news: "Apple sent another code. Enter that one.")), { AnyView(AppleAccountSheet(model: session.model, mode: .add)) }),
            ("apple-code-sending", .firstScreen, state([], goesOn: .sendsCode, pending: code(onDevices)), { AnyView(AppleAccountSheet(model: session.model, mode: .add)) }),
            ("apple-code-checking", .firstScreen, state([], goesOn: .checksCode, pending: code(onDevices)), { AnyView(AppleAccountSheet(model: session.model, mode: .add)) }),
            ("settings-codes-for-two-accounts", .everyScreen, state(waits, pending: code(onDevices), code(onDevices, for: "somebody.new@example.com")), settings),
            ("apple-team-not-read", .firstScreen, state([], error: "Apple took the sign-in, but your computer could not read which Apple team belongs to this account, so it is not added. Try again in a few minutes."), { AnyView(AppleAccountSheet(model: session.model, mode: .add, typed: CaptureFixture.appleID)) }),
            ("installed-cut-off", .firstScreen, state(cutOff), installed),
            ("installed-sign-in-later", .firstScreen, state(isOver), installed),
            ("remove-account-that-waits", .everyScreen, state(waits), { AnyView(AccountRemovalSheet(removal: AccountRemoval(session.model.accounts[0], goes("", and: ["The sign-in that is waiting for a code from Apple"]))) {}) }),
            ("remove-account-with-a-pause", .everyScreen, state(isOver), { AnyView(AccountRemovalSheet(removal: AccountRemoval(session.model.accounts[0], goes(" When you add it again, you can still sign in only after 2:05 PM."))) {}) }),
        ]
        for look in looks {
            try look.apply()
            let screen = try look.screen()
            for appearance in CaptureAppearance.standard {
                try await capture(look.name, appearance: appearance, into: output, extent: look.extent, reapply: look.apply, screen: screen)
            }
        }
        session.model.appleSignInProblems = [:]
        session.model.appleErrands = [:]
        session.model.appleCodes = []
    }

    /// A code is open for one account while the other waits for its password. Each opens its own sheet.
    func testCapture17TwoAccountsAndOneCode() async throws {
        let output = try captureDirectory()
        let now = Date()
        let session = CaptureSession(routes: [:])
        defer { session.tearDown() }
        try session.pair()
        let apply: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            session.model.accounts = try CaptureFixture.decode([AccountDTO].self, from:
                CaptureFixture.accounts(now: now, status: "requires_2fa", waitsBecause: "Apple wants a code.", needs: "code")
                    + CaptureFixture.accounts(now: now, status: "session_expired", waitsBecause: "Apple refused the saved password. SideLink does not send it again.", needs: "password", id: "account-second", appleId: "second@example.com"))
            session.model.open(PendingAppleAuthContext(
                mode: .signIn, appleId: CaptureFixture.appleID, password: "", accountId: nil,
                codeHint: "Enter the 6-digit code shown on your other Apple devices.", codeProblem: nil
            ))
        }
        try apply()
        let pending = try XCTUnwrap(session.model.appleCodes.first)
        let second = try XCTUnwrap(session.model.accounts.last)
        let screens: [(name: String, screen: AnyView)] = [
            ("two-accounts-code-of-the-first", AnyView(AppleAccountSheet(model: session.model, mode: .enterCode(pending, accounts: session.model.accounts)))),
            ("two-accounts-form-of-the-second", AnyView(AppleAccountSheet(model: session.model, mode: .signIn(to: second, pending: pending)))),
        ]
        for appearance in CaptureAppearance.standard {
            try await capture("two-accounts-settings", appearance: appearance, into: output, extent: .everyScreen, reapply: apply, screen: AnyView(SettingsTab(model: session.model, permissions: PermissionCoordinator.shared)))
            for (name, screen) in screens {
                try await capture(name, appearance: appearance, into: output, reapply: apply, screen: screen)
            }
        }
    }

    /// The one switch for automatic renewal, and an app card while it is off.
    func testCapture14AutomaticRenewal() async throws {
        let output = try captureDirectory()
        let now = Date()
        let session = CaptureSession(routes: [:])
        defer { session.tearDown() }
        try session.pair()
        let model = session.model
        func receive(isOn: Bool) { model.config?.schedulerEnabled = isOn }
        let states: [(name: String, set: @MainActor () -> Void)] = [
            ("on", { receive(isOn: true) }),
            ("off", { receive(isOn: false) }),
            // Shown on, then the computer says that it was turned off there.
            ("changed-elsewhere", { receive(isOn: true); receive(isOn: false) }),
            ("out-of-reach", { model.hostReachable = false }),
            ("not-confirmed", { model.automaticRenewalChange = .outcomeUnknown }),
        ]
        for state in states {
            try session.applyPairedHostState(now: now)
            state.set()
            let screen = AnyView(ScrollView { AutomaticRenewalCard(model: model, askEveryMinutes: .constant(30)).padding(16) }.background(Color(uiColor: .systemGroupedBackground)))
            for appearance in CaptureAppearance.standard {
                try await capture("automatic-renewal-\(state.name)", appearance: appearance, into: output, screen: screen)
            }
            model.automaticRenewalChange = nil
        }

        let turnedOff: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            try session.applyInstalledState(now: now, trailLog: .due)
            receive(isOn: false)
            model.autoRefreshStates = try CaptureFixture.decode([AutoRefreshStateDTO].self, from: CaptureFixture.autoRefreshStates(now: now, trailLog: .due).map { state in
                state.merging([
                    "isDue": state["needsRefresh"]!, "needsRefresh": false, "automaticRenewal": false, "mayRenewInBackground": false,
                    "waitsFor": state["needsRefresh"] as? Bool == true ? "owner" : NSNull(),
                    // In the words of the computer
                    "nextStep": state["needsRefresh"] as? Bool == true ? "Automatic renewal is off, so SideLink waits until you renew it yourself." : NSNull(),
                ]) { _, new in new }
            })
        }
        try turnedOff()
        let installed = AnyView(InstalledTab(model: model))
        for appearance in CaptureAppearance.standard {
            try await capture("installed-renewal-off", appearance: appearance, into: output, extent: .everyScreen, reapply: turnedOff, screen: installed)
        }
    }

    /// While a change is on its way, and when the computer refused it.
    func testCapture15AutomaticRenewalSendingAndRefused() async throws {
        let output = try captureDirectory()
        let session = CaptureSession(routes: [:])
        defer { session.tearDown() }
        try session.pair()
        let model = session.model
        try session.applyPairedHostState(now: Date())
        let screen = AnyView(ScrollView { AutomaticRenewalCard(model: model, askEveryMinutes: .constant(30)).padding(16) }.background(Color(uiColor: .systemGroupedBackground)))
        model.automaticRenewalChange = .submitting
        for appearance in CaptureAppearance.standard {
            try await capture("automatic-renewal-sending", appearance: appearance, into: output, screen: screen)
        }
        model.automaticRenewalChange = nil
        model.automaticRenewalRefusal = "SideLink on your computer is too old to change this from here. Change it there, or update it."
        for appearance in CaptureAppearance.standard {
            try await capture("automatic-renewal-refused", appearance: appearance, into: output, screen: screen)
        }
    }

    func testCapture13SourcesSearchLogsAndPairing() async throws {
        let output = try captureDirectory()
        let now = Date()
        let session = try CaptureSession(routes: [
            "/api/helper/trusted-sources": CaptureFixture.envelope(CaptureFixture.trustedSources()),
            "/api/helper/logs": CaptureFixture.envelope(CaptureFixture.computerLogs(now: now)),
        ])
        defer { session.tearDown() }
        try session.pair()
        let catalog = try CaptureFixture.decode(SourceManifestDTO.self, from: CaptureFixture.sourceManifest())
        let apply: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            try session.applyInstalledState(now: now)
            session.model.sourceCatalogs = [SourceCatalog(sourceId: "example", sourceURL: "https://example.com/source.json", manifest: catalog, isBuiltIn: false)]
            session.model.sourceCatalogFailures = [FailedSource(sourceId: "old", url: "https://example.com/old.json", name: "Old Source", problem: "Your computer has not loaded its apps.", isBuiltIn: false)]
        }
        try apply()
        let model = session.model
        let app = try XCTUnwrap(catalog.apps.first)
        let pages: [(name: String, screen: AnyView)] = [
            ("search", AnyView(SearchTab(model: model))),
            ("sources", AnyView(SourcesTab(model: model))),
            ("source-app", AnyView(NavigationStack { SourceAppShowcaseView(model: model, app: app, sourceName: catalog.name) })),
            ("trusted-sources", AnyView(NavigationStack { TrustedSourcesView(model: model) })),
            ("logs", AnyView(NavigationStack { LogsView(model: model) })),
            ("pairing-sheet", AnyView(PairingSheet(model: model))),
        ]
        for page in pages {
            for appearance in CaptureAppearance.standard {
                try await capture(page.name, appearance: appearance, into: output, extent: .everyScreen, reapply: apply, screen: page.screen)
            }
        }
    }

    func testCapture07AppIDs() async throws {
        let output = try captureDirectory()
        let now = Date()
        let session = CaptureSession(routes: [:])
        defer { session.tearDown() }
        try session.pair()
        let apply: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            try session.applyInstalledState(now: now)
        }
        try apply()
        let screen = AnyView(NavigationStack { AppIDsView(model: session.model) })
        for appearance in CaptureAppearance.standard {
            try await capture("app-ids", appearance: appearance, into: output, reapply: apply, screen: screen)
        }
    }

    func testCapture08InstallConsoleCodeAndNoCancel() async throws {
        let output = try captureDirectory()
        let now = Date()
        let waiting = try XCTUnwrap(CaptureFixture.activityJobs(now: now).first)
        var installing = CaptureFixture.runningRefreshJob(now: now)
        installing["currentStep"] = "install"
        installing["detail"] = "Now: Install"
        let note = "SideLink installs this app without its watch app, because it cannot sign that. The rest of the app stays as it is."
        // The computer sets the step of now and how it stands together.
        installing["steps"] = try XCTUnwrap(installing["steps"] as? [[String: Any]]).map { step in
            let name = step["name"] as? String
            let status = ["install": "running", "register": "pending"][name] ?? "completed"
            return step.merging(name == "validate" ? ["status": status, "note": note] : ["status": status]) { $1 }
        }
        installing["eligibleCommands"] = [String]()

        let asked = waiting.merging(["detail": "Enter the 6-digit code shown on your other Apple devices."]) { $1 }
        let other = waiting.merging(["detail": "Apple sent another code. Enter that one."]) { $1 }
        for (name, fixture, news) in [("install-console-wrong-code", waiting, nil), ("install-console-other-code", other, nil), ("install-console-new-code", asked, "Apple sent a new code."), ("install-console-no-cancel", installing, nil)] as [(String, [String: Any], String?)] {
            let job = try CaptureFixture.decode(InstallJobDetailDTO.self, from: fixture)
            let session = CaptureSession(routes: [:])
            defer { session.tearDown() }
            try session.pair()
            let apply: @MainActor () throws -> Void = {
                let model = session.model
                try session.applyPairedHostState(now: now)
                // The Mac has answered, so the code can be sent.
                model.dailyOperations = try CaptureFixture.decode(DailyOperationsSnapshotDTO.self, from: TodayCaptureScenario.renewed.snapshot(now: now))
                model.mergeOperationJobs([job])
                model.publishActivityListAuthority([job], readGeneration: model.beginActivityListAuthorityRead())
                model.activeInstallJob = job
                model.installConsolePresentationJobId = job.id
                model.installCodeNews = news
                model.markLoaded(.taskLog(jobId: job.id))
            }
            try apply()
            let screen = AnyView(InstallConsoleSheet(model: session.model))
            for appearance in CaptureAppearance.standard {
                try await capture(name, appearance: appearance, into: output, reapply: apply, screen: screen)
            }
            // The steps stand further down.
            try await capture("\(name)-all", appearance: .accessibility3Light, into: output, extent: .everyScreen, reapply: apply, screen: screen)
        }
    }

    func testCapture09AppleCodeAndAppIDsWithoutALimit() async throws {
        let output = try captureDirectory()
        let now = Date()
        let session = CaptureSession(routes: [:])
        defer { session.tearDown() }
        try session.pair()

        let phones = [
            AppleTrustedPhoneNumberDTO(id: 1, numberWithDialCode: "+1 (•••) •••-••12"),
            AppleTrustedPhoneNumberDTO(id: 2, numberWithDialCode: "+1 (•••) •••-••34"),
        ]
        let sheets: [(name: String, hint: String?, problem: String?, error: String?)] = [
            ("apple-code-refused", "Enter the 6-digit code shown on your other Apple devices.", nil, "That code was wrong. Enter the newest code from Apple."),
            ("apple-code-sms-sent", "Enter the 6-digit code Apple sent by SMS to +1 (•••) •••-••34.", nil, nil),
            ("apple-code-sms-not-sent", "Apple has not sent a code yet.", "Apple did not send a code. Try another phone number, or ask again later.", nil),
            ("apple-code-older-computer", nil, nil, nil),
        ]
        for sheet in sheets {
            let apply: @MainActor () throws -> Void = {
                try session.applyPairedHostState(now: now)
                session.model.open(PendingAppleAuthContext(
                    mode: .reauth,
                    appleId: CaptureFixture.appleID,
                    password: "",
                    accountId: CaptureFixture.accountID,
                    trustedPhoneNumbers: phones,
                    codeHint: sheet.hint,
                    codeProblem: sheet.problem,
                    error: sheet.error
                ))
            }
            try apply()
            let codeSheet = AnyView(AppleAccountSheet(model: session.model, mode: .reauth(accountId: CaptureFixture.accountID, opensCode: true)))
            for appearance in CaptureAppearance.standard {
                try await capture(sheet.name, appearance: appearance, into: output, reapply: apply, screen: codeSheet)
            }
        }
        session.model.errorMessage = nil

        // The same form for an account that is new here has its own title.
        let newAccount: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            session.model.appleCodes = []
            session.model.open(PendingAppleAuthContext(
                mode: .signIn, appleId: "new@example.com", password: "", accountId: nil, trustedPhoneNumbers: phones,
                codeHint: "Enter the 6-digit code shown on your other Apple devices.", codeProblem: nil
            ))
        }
        try newAccount()
        try await capture("apple-code-new-account", appearance: .light, into: output, reapply: newAccount, screen: AnyView(AppleAccountSheet(model: session.model, mode: .add)))
        session.model.appleCodes = []

        let noLimit: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            try session.applyInstalledState(now: now)
            var usage = CaptureFixture.appIdUsage()
            usage[0]["weeklyLimit"] = NSNull()
            session.model.appIdUsage = try CaptureFixture.decode([HelperAppIdUsageDTO].self, from: usage)
        }
        try noLimit()
        let certificates: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            session.model.certificates = try CaptureFixture.decode([HelperCertificateDTO].self, from: CaptureFixture.certificates(now: now))
        }
        for appearance in CaptureAppearance.standard {
            try await capture("certificates", appearance: appearance, into: output, reapply: certificates, screen: AnyView(NavigationStack { CertificatesView(model: session.model) }))
        }

        let appIDs = AnyView(NavigationStack { AppIDsView(model: session.model) })
        for appearance in CaptureAppearance.standard {
            try await capture("app-ids-no-limit", appearance: appearance, into: output, reapply: noLimit, screen: appIDs)
        }
    }

    /// Every list when the computer did not answer, and then with what was known before.
    func testCapture16WhatDidNotLoad() async throws {
        let output = try captureDirectory()
        let now = Date()
        let session = CaptureSession(routes: [:])
        defer { session.tearDown() }
        try session.pair()
        let model = session.model
        let catalog = try CaptureFixture.decode(SourceManifestDTO.self, from: CaptureFixture.sourceManifest())
        let fail: @MainActor () -> Void = {
            model.markNotLoaded(
                .accounts, .devices, .files, .apps, .otherApps, .sources, .trustedSources, .activity, .logs, .appIds, .certificates,
                because: "Could not connect to the server."
            )
            model.activityError = "SideLink could not reach your computer."
            model.errorMessage = nil
        }
        let pages: [(name: String, screen: AnyView)] = [
            ("installed", AnyView(InstalledTab(model: model))),
            ("search", AnyView(SearchTab(model: model))),
            ("sources", AnyView(SourcesTab(model: model))),
            ("settings", AnyView(SettingsTab(model: model, permissions: PermissionCoordinator.shared))),
            ("app-ids", AnyView(NavigationStack { AppIDsView(model: model) })),
            ("certificates", AnyView(NavigationStack { CertificatesView(model: model) })),
            ("logs", AnyView(NavigationStack { LogsView(model: model) })),
            ("activity", AnyView(NavigationStack { ActivityView(model: model) })),
        ]
        for page in pages {
            for appearance in CaptureAppearance.standard {
                try await capture("not-loaded-\(page.name)", appearance: appearance, into: output, reapply: fail, screen: page.screen)
            }
        }
        // Where the list itself stands further down.
        try await capture("not-loaded-installed-all", appearance: .light, into: output, extent: .everyScreen, reapply: fail, screen: pages[0].screen)
        try await capture("not-loaded-sources-all", appearance: .accessibility3Light, into: output, extent: .everyScreen, reapply: fail, screen: pages[2].screen)
        try await capture("not-loaded-settings-all", appearance: .light, into: output, extent: .everyScreen, reapply: fail, screen: pages[3].screen)

        let known: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            try session.applyInstalledState(now: now, trailLog: .due)
            model.sourceCatalogs = [SourceCatalog(sourceId: "example", sourceURL: "https://example.com/source.json", manifest: catalog, isBuiltIn: false)]
            fail()
        }
        try known()
        for page in pages.prefix(3) {
            for appearance in CaptureAppearance.standard {
                try await capture("out-of-date-\(page.name)", appearance: appearance, into: output, extent: .everyScreen, reapply: known, screen: page.screen)
            }
        }
    }

    /// An app that is not on the device for new installs.
    func testCapture17TwoDevicesInInstalled() async throws {
        let output = try captureDirectory()
        let now = Date()
        let session = CaptureSession(routes: [:])
        defer { session.tearDown() }
        try session.pair()
        let apply: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            try session.applyInstalledState(now: now, trailLog: .due)
            var second = CaptureFixture.devices()[0]
            second["udid"] = "TEST-IPHONE-SIMULATED-0002"
            second["name"] = "Kitchen iPhone"
            session.model.devices += try CaptureFixture.decode([DeviceDTO].self, from: [second])
            session.model.selectedDeviceUdid = "TEST-IPHONE-SIMULATED-0002"
        }
        try apply()
        let install = try XCTUnwrap(session.model.installedApps.first)
        let card = AnyView(ScrollView { InstalledTab(model: session.model).installedAppCard(install).padding(16) }.background(Color(uiColor: .systemGroupedBackground)))
        for appearance in CaptureAppearance.standard {
            try await capture("card-two-devices", appearance: appearance, into: output, reapply: apply, screen: card)
        }
    }

    func testCapture18CameraPairingAndInstallStates() async throws {
        let output = try captureDirectory()
        let now = Date()
        let session = CaptureSession(routes: [:])
        defer { session.tearDown() }
        let model = session.model

        for (name, answer) in [("scanner-not-allowed", CameraAccess.Answer.notAllowed), ("scanner-did-not-start", .unavailable)] {
            for appearance in CaptureAppearance.standard {
                try await capture(name, appearance: appearance, into: output, screen: AnyView(PairingQRScannerSheet(onPayload: { _ in }, access: answer)))
            }
        }

        UserDefaults.standard.set(true, forKey: "mustPairAgainAfterUpdate")
        let today = AnyView(TodayTab(model: model, onNavigate: { _ in }))
        for appearance in CaptureAppearance.standard {
            try await capture("today-pair-again", appearance: appearance, into: output, screen: today)
        }
        UserDefaults.standard.removeObject(forKey: "mustPairAgainAfterUpdate")

        UserDefaults.standard.set(SidelinkPermissionState.unconfirmed.rawValue, forKey: PermissionCoordinator.localNetworkStateKey)
        let unconfirmed = PermissionCoordinator()
        UserDefaults.standard.removeObject(forKey: PermissionCoordinator.localNetworkStateKey)
        for appearance in CaptureAppearance.standard {
            try await capture("settings-network-not-confirmed", appearance: appearance, into: output, extent: .everyScreen, screen: AnyView(SettingsTab(model: model, permissions: unconfirmed)))
        }

        try session.pair()
        let sending = AnyView(ScrollView { SendingAppFile {}.padding(16) }.background(Color(uiColor: .systemGroupedBackground)))
        for appearance in CaptureAppearance.standard {
            try await capture("sending-app-file", appearance: appearance, into: output, screen: sending)
        }

        let job = try CaptureFixture.decode(InstallJobDetailDTO.self, from: CaptureFixture.failedRefreshJob(now: now))
        let sheet = AnyView(InstallConsoleSheet(model: model))
        let logFailed: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            model.dailyOperations = try CaptureFixture.decode(DailyOperationsSnapshotDTO.self, from: TodayCaptureScenario.renewed.snapshot(now: now))
            model.activeInstallJob = job
            model.installConsolePresentationJobId = job.id
            model.markNotLoaded(.taskLog(jobId: job.id), because: "Could not connect to the server.")
        }
        try logFailed()
        for appearance in CaptureAppearance.standard {
            try await capture("install-console-log-not-loaded", appearance: appearance, into: output, extent: .everyScreen, reapply: logFailed, screen: sheet)
        }
        model.activeInstallJob = nil
        let changed: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            model.prepareInstallConsole(title: "Pocket Ledger", subtitle: "From Example Source. Signed with signing@example.com, for Test iPhone.")
            model.errorMessage = HelperViewModel.installChoiceChanged
        }
        try changed()
        for appearance in CaptureAppearance.standard {
            try await capture("install-console-choice-changed", appearance: appearance, into: output, reapply: changed, screen: sheet)
        }
    }

    /// What has no answer yet, what goes with an Apple Account, and sources and states that did not load.
    func testCapture19WhatIsNotKnown() async throws {
        let output = try captureDirectory()
        let now = Date()
        let session = CaptureSession(routes: [:])
        defer { session.tearDown() }
        try session.pair()
        let model = session.model
        let pairing = try XCTUnwrap(model.currentPairingIdentity()?.id)
        func order(_ key: String, _ name: String, _ work: UnansweredOrder.Work) -> UnansweredOrder {
            UnansweredOrder(key: key, pairingId: pairing, work: work, appName: name, deviceName: "Test iPhone")
        }
        let install = order("a", "Pocket Ledger", .install(fileId: "f", link: nil, accountId: "a", deviceUdid: "d"))
        let renewal = order("b", "Trail Log", .renewal(appId: "t"))
        let job = try decoded(InstallJobDetailDTO.self, StandInComputer.job("job", "completed", outcome: #""installed""#))
        let today: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            model.dailyOperations = try CaptureFixture.decode(DailyOperationsSnapshotDTO.self, from: TodayCaptureScenario.renewed.snapshot(now: now))
        }
        let states: [(name: String, apply: @MainActor () -> Void)] = [
            ("waiting", { model.unansweredOrders = [install]; model.orderNews = []; model.ordersCannotBeFound = false }),
            ("older-computer", { model.unansweredOrders = [install]; model.orderNews = []; model.ordersCannotBeFound = true }),
            ("found-out", { model.unansweredOrders = []; model.orderNews = [OrderNews(order: install, job: job), OrderNews(order: renewal, job: nil)] }),
        ]
        for state in states {
            let apply: @MainActor () throws -> Void = { try today(); state.apply() }
            try apply()
            for appearance in CaptureAppearance.extremes {
                try await capture("no-answer-\(state.name)", appearance: appearance, into: output, extent: .everyScreen, reapply: apply, screen: AnyView(TodayTab(model: model, onNavigate: { _ in })))
            }
        }
        model.orderNews = []

        let lost: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            model.prepareInstallConsole(title: "Pocket Ledger", subtitle: "From Example Source. Signed with signing@example.com, for Test iPhone.")
            let target = try XCTUnwrap(model.installTarget)
            model.lastInstallOrder = InstallOrder(file: .inLibrary(id: "f"), appName: "Pocket Ledger", origin: "From Library", target: target, key: "a")
            model.unansweredOrders = [install]
            model.errorMessage = HelperViewModel.mayHaveArrived
        }
        try lost()
        for appearance in CaptureAppearance.extremes {
            try await capture("no-answer-install", appearance: appearance, into: output, extent: .everyScreen, reapply: lost, screen: AnyView(InstallConsoleSheet(model: model)))
        }
        model.errorMessage = nil
        model.unansweredOrders = []

        try session.applyPairedHostState(now: now)
        let account = try XCTUnwrap(model.accounts.first)
        let said = AccountRemovalDTO(
            message: "Remove \(account.appleId)? The apps stay on your devices and work until they expire, but SideLink can no longer renew them. It deletes for good what is below, and signing in again does not bring it back.",
            losses: [
                "The install settings of Pocket Ledger on Test iPhone (…0001), which works until Friday, January 8",
                "The install settings of Pocket Ledger on Kitchen iPhone (…0002), which works until Sunday, January 10",
                "The install settings of Trail Log on Test iPhone (…0001), which has expired",
                "Everything in Activity that was done with this Apple Account",
                "Its saved password, certificates and App IDs in SideLink",
            ]
        )
        for (name, removal) in [("remove-account", AccountRemoval(account, said)), ("remove-account-older-computer", AccountRemoval(unknownFor: account))] {
            for appearance in CaptureAppearance.extremes {
                try await capture(name, appearance: appearance, into: output, extent: .everyScreen, screen: AnyView(AccountRemovalSheet(removal: removal) {}))
            }
        }

        let sources: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            model.sourceCatalogs = []
            model.sourceCatalogFailures = [
                FailedSource(sourceId: "old", url: "https://example.com/a-folder-with-a-long-name/old-source.json", name: "Old Source", problem: "Your computer has not loaded its apps.", isBuiltIn: false),
                FailedSource(sourceId: nil, url: HelperViewModel.officialSourceURL, name: nil, problem: "The Internet connection appears to be offline.", isBuiltIn: true),
            ]
        }
        try sources()
        for appearance in CaptureAppearance.extremes {
            try await capture("sources-not-loaded", appearance: appearance, into: output, extent: .everyScreen, reapply: sources, screen: AnyView(SourcesTab(model: model)))
        }
        model.sourceCatalogFailures = []
        for appearance in CaptureAppearance.extremes {
            try await capture("source-being-added", appearance: appearance, into: output, screen: AnyView(ImportSourceSheet(sourceURL: "https://example.com/source.json", isBeingAdded: true, onCancel: {}, onImport: {})))
        }

        let before: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            try session.applyInstalledState(now: now, trailLog: .waits)
            model.markNotLoaded(.renewals, .otherApps, because: "Could not connect to the server.")
        }
        try before()
        for appearance in CaptureAppearance.extremes {
            try await capture("installed-from-before", appearance: appearance, into: output, extent: .everyScreen, reapply: before, screen: AnyView(InstalledTab(model: model)))
        }

        let again: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            try session.applyInstalledState(now: now, trailLog: .due)
            var apps = CaptureFixture.installedApps(now: now, trailLog: .due)
            apps[0]["mustInstallAgain"] = "other-team"
            apps[0]["installAgainText"] = "This app belongs to another Apple team than the one SideLink uses now, so SideLink cannot renew it. You can install it again from Library, but the new app starts without its data. Save or export that first, and keep the old app until you have checked the new one."
            model.installedApps = try CaptureFixture.decode([InstalledAppDTO].self, from: apps)
        }
        try again()
        let stopped = try XCTUnwrap(model.installedApps.first { $0.mustInstallAgain != nil })
        let card = AnyView(ScrollView { InstalledTab(model: model).installedAppCard(stopped).padding(16) }.background(Color(uiColor: .systemGroupedBackground)))
        for appearance in CaptureAppearance.extremes {
            try await capture("card-install-again", appearance: appearance, into: output, extent: .everyScreen, reapply: again, screen: card)
            try await capture("installed-install-again", appearance: appearance, into: output, extent: .everyScreen, reapply: again, screen: AnyView(InstalledTab(model: model)))
        }

        let longNames: @MainActor () throws -> Void = {
            try session.applyPairedHostState(now: now)
            var account = CaptureFixture.accounts(now: now)[0]
            account["appleId"] = "signing.for.the.whole.family@mail.example.com"
            model.accounts = try CaptureFixture.decode([AccountDTO].self, from: [account])
            var device = CaptureFixture.devices()[0]
            device["name"] = "The Old iPhone in the Kitchen Drawer"
            model.devices = try CaptureFixture.decode([DeviceDTO].self, from: [device])
        }
        try longNames()
        for appearance in CaptureAppearance.extremes {
            try await capture("settings-long-names", appearance: appearance, into: output, extent: .everyScreen, reapply: longNames, screen: AnyView(SettingsTab(model: model, permissions: .shared)))
        }
    }

    // MARK: - Rendering

    private func captureDirectory() throws -> URL {
        let raw = ProcessInfo.processInfo.environment[Self.captureDirectoryVariable]?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !raw.isEmpty else {
            throw CaptureFailure(
                "\(Self.captureDirectoryVariable) is not set. NativeScreenCaptureTests runs only in the "
                    + "native-verify capture step, which passes TEST_RUNNER_\(Self.captureDirectoryVariable) to xcodebuild."
            )
        }
        let directory = URL(fileURLWithPath: raw, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory
    }

    private func capture(
        _ name: String,
        appearance: CaptureAppearance,
        into directory: URL,
        extent: Extent = .firstScreen,
        reapply: (@MainActor () throws -> Void)? = nil,
        screen: AnyView
    ) async throws {
        let scene = try foregroundScene()
        let animationsWereEnabled = UIView.areAnimationsEnabled
        UIView.setAnimationsEnabled(false)
        defer { UIView.setAnimationsEnabled(animationsWereEnabled) }

        let root: AnyView
        if let dynamicTypeSize = appearance.dynamicTypeSize {
            root = AnyView(screen.dynamicTypeSize(dynamicTypeSize))
        } else {
            root = screen
        }
        let controller = UIHostingController(rootView: root)
        if let category = appearance.contentSizeCategory {
            controller.traitOverrides.preferredContentSizeCategory = category
        }

        let screenSize = scene.screen.bounds.size
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(origin: .zero, size: screenSize)
        window.overrideUserInterfaceStyle = appearance.style
        window.windowLevel = UIWindow.Level(rawValue: UIWindow.Level.alert.rawValue + 1)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }

        try await settle(window)
        if let reapply {
            try reapply()
            try await settle(window)
        }
        switch extent {
        case .firstScreen:
            try write(window, "\(name)-\(appearance.suffix).png", to: directory)
        case .tallWindow:
            try await expandToContent(window)
            try write(window, "\(name)-full-\(appearance.suffix).png", to: directory)
        case .everyScreen:
            var number = 1
            try write(window, "\(name)-\(appearance.suffix)-\(number).png", to: directory)
            while try await scrollOneScreen(window) {
                number += 1
                guard number <= Self.maximumScreens else { throw CaptureFailure("\(name) does not end after \(Self.maximumScreens) screens.") }
                try write(window, "\(name)-\(appearance.suffix)-\(number).png", to: directory)
            }
        }
    }

    private func write(_ window: UIWindow, _ fileName: String, to directory: URL) throws {
        let data = try snapshot(window)
        try data.write(to: directory.appendingPathComponent(fileName), options: .atomic)
        XCTAssertGreaterThan(
            data.count,
            Self.minimumPNGBytes,
            "\(fileName) is suspiciously small and may be a blank capture"
        )
    }

    /// False at the end of the page. A little of the last screen stays visible, so nothing is lost between two pictures.
    private func scrollOneScreen(_ window: UIWindow) async throws -> Bool {
        guard let scrollView = primaryScrollView(in: window) else { return false }
        let inset = scrollView.adjustedContentInset
        let end = scrollView.contentSize.height + inset.bottom - scrollView.bounds.height
        guard scrollView.contentOffset.y < end - 1 else { return false }
        let step = scrollView.bounds.height - inset.top - inset.bottom - 80
        scrollView.setContentOffset(CGPoint(x: scrollView.contentOffset.x, y: min(scrollView.contentOffset.y + step, end)), animated: false)
        try await settle(window, iterations: 3)
        return true
    }

    private func foregroundScene() throws -> UIWindowScene {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard let scene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first else {
            throw CaptureFailure("No UIWindowScene is connected to the test host application.")
        }
        return scene
    }

    private func settle(_ window: UIWindow, iterations: Int = 6) async throws {
        for _ in 0 ..< iterations {
            window.setNeedsLayout()
            window.layoutIfNeeded()
            CATransaction.flush()
            try await Task.sleep(nanoseconds: 150_000_000)
        }
    }

    /// Grows the window until the primary scroll view shows all of its content.
    private func expandToContent(_ window: UIWindow) async throws {
        for _ in 0 ..< 5 {
            guard let scrollView = primaryScrollView(in: window) else { return }
            let inset = scrollView.adjustedContentInset
            let visibleHeight = scrollView.bounds.height - inset.top - inset.bottom
            let overflow = scrollView.contentSize.height - visibleHeight
            guard overflow > 1 else { break }
            let targetHeight = min(window.bounds.height + overflow.rounded(.up), Self.maximumCaptureHeight)
            guard targetHeight > window.bounds.height + 1 else { break }
            window.frame = CGRect(
                origin: .zero,
                size: CGSize(width: window.bounds.width, height: targetHeight)
            )
            try await settle(window)
        }
        if let scrollView = primaryScrollView(in: window) {
            scrollView.setContentOffset(
                CGPoint(x: 0, y: -scrollView.adjustedContentInset.top),
                animated: false
            )
            try await settle(window, iterations: 2)
        }
    }

    private func primaryScrollView(in root: UIView) -> UIScrollView? {
        var best: UIScrollView?
        var pending: [UIView] = [root]
        while let view = pending.popLast() {
            if let scrollView = view as? UIScrollView,
               scrollView.bounds.width >= root.bounds.width * 0.9,
               // Not the pages beside this one, which the first run keeps ready.
               scrollView.convert(scrollView.bounds, to: root).midX.rounded() == root.bounds.midX.rounded(),
               // Nor the one that holds those pages, which scrolls sideways.
               scrollView.contentSize.width <= scrollView.bounds.width + 1,
               scrollView.contentSize.height > (best?.contentSize.height ?? 0) {
                best = scrollView
            }
            pending.append(contentsOf: view.subviews)
        }
        return best
    }

    private func snapshot(_ window: UIWindow) throws -> Data {
        let format = UIGraphicsImageRendererFormat(for: window.traitCollection)
        format.opaque = true
        if window.bounds.height > 3_000 {
            format.scale = 2
        }
        let renderer = UIGraphicsImageRenderer(bounds: window.bounds, format: format)
        var didDraw = false
        let image = renderer.image { _ in
            didDraw = window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        guard didDraw else {
            throw CaptureFailure("drawHierarchy(in:afterScreenUpdates:) could not render the capture window.")
        }
        guard let data = image.pngData() else {
            throw CaptureFailure("The rendered capture could not be encoded as PNG.")
        }
        return data
    }
}

// MARK: - Capture support

private struct CaptureFailure: LocalizedError {
    let message: String

    init(_ message: String) {
        self.message = message
    }

    var errorDescription: String? { message }
}

private struct CaptureAppearance {
    let suffix: String
    let style: UIUserInterfaceStyle
    let dynamicTypeSize: DynamicTypeSize?
    let contentSizeCategory: UIContentSizeCategory?

    static let light = CaptureAppearance(
        suffix: "light",
        style: .light,
        dynamicTypeSize: nil,
        contentSizeCategory: nil
    )
    static let dark = CaptureAppearance(
        suffix: "dark",
        style: .dark,
        dynamicTypeSize: nil,
        contentSizeCategory: nil
    )
    static let accessibility3Light = CaptureAppearance(
        suffix: "accessibility3-light",
        style: .light,
        dynamicTypeSize: .accessibility3,
        contentSizeCategory: .accessibilityExtraLarge
    )
    static let largestLight = CaptureAppearance(
        suffix: "largest-light",
        style: .light,
        dynamicTypeSize: .accessibility5,
        contentSizeCategory: .accessibilityExtraExtraExtraLarge
    )
    static let largestDark = CaptureAppearance(
        suffix: "largest-dark",
        style: .dark,
        dynamicTypeSize: .accessibility5,
        contentSizeCategory: .accessibilityExtraExtraExtraLarge
    )
    static let standard: [CaptureAppearance] = [.light, .dark, .accessibility3Light]
    static let extremes: [CaptureAppearance] = [.light, .dark, .largestLight, .largestDark]
}

/// Serves fixture envelopes for exact request paths and answers every other
/// request with a 404 so no capture ever depends on a real host.
private struct CaptureFixtureHost {
    let routes: [String: Data]

    func respond(to request: URLRequest) throws -> (Data, URLResponse) {
        guard let url = request.url else {
            throw URLError(.badURL)
        }
        let body = routes[url.path]
        guard let response = HTTPURLResponse(
            url: url,
            statusCode: body == nil ? 404 : 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        ) else {
            throw URLError(.badServerResponse)
        }
        return (body ?? Data(#"{"ok":false,"error":"Not part of the screen-capture fixture."}"#.utf8), response)
    }
}

@MainActor
private final class CaptureSession {
    let model: HelperViewModel
    private let credentials: LifecyclePairingCredentialStore

    init(routes: [String: Data]) {
        CaptureSession.resetPersistedHelperState()
        let store = LifecyclePairingCredentialStore()
        let host = CaptureFixtureHost(routes: routes)
        credentials = store
        model = HelperViewModel(
            api: APIClient(transport: { request in try host.respond(to: request) }),
            sseClient: LifecycleSSEStream(),
            sseReconnectSleep: { _ in },
            loadStoredPairingIdentity: store.load,
            storePairingIdentity: store.store,
            revokeStoredPairingIdentity: store.revoke,
            startLongLivedServices: false
        )
    }

    func pair() throws {
        model.backendURL = CaptureFixture.hostURL
        guard model.replacePairingIdentity(baseURL: CaptureFixture.hostURL, token: "capture-fixture-token"),
              credentials.load() != nil
        else {
            throw CaptureFailure("The fixture pairing identity could not be committed.")
        }
    }

    func applyPairedHostState(now: Date) throws {
        model.serverName = CaptureFixture.hostName
        model.serverVersion = CaptureFixture.hostVersion
        model.accounts = try CaptureFixture.decode([AccountDTO].self, from: CaptureFixture.accounts(now: now))
        model.devices = try CaptureFixture.decode([DeviceDTO].self, from: CaptureFixture.devices())
        model.config = try CaptureFixture.decode(HelperConfigDTO.self, from: CaptureFixture.config())
        model.primarySigningAccountId = CaptureFixture.accountID
        model.selectedAccountId = CaptureFixture.accountID
        model.selectedDeviceUdid = CaptureFixture.deviceID
        model.hostReachable = true
        model.hostLastReachedAt = now
        model.errorMessage = nil
        model.markLoaded(.accounts, .devices, .sources, .trustedSources, .certificates)
    }

    func applyInstalledState(now: Date, trailLog: TrailLogState = .needsReview) throws {
        model.installedApps = try CaptureFixture.decode(
            [InstalledAppDTO].self,
            from: CaptureFixture.installedApps(now: now, trailLog: trailLog)
        )
        model.autoRefreshStates = try CaptureFixture.decode(
            [AutoRefreshStateDTO].self,
            from: CaptureFixture.autoRefreshStates(now: now, trailLog: trailLog)
        )
        model.appIds = try CaptureFixture.decode([HelperAppIdDTO].self, from: CaptureFixture.appIds(now: now))
        model.appIdUsage = try CaptureFixture.decode([HelperAppIdUsageDTO].self, from: CaptureFixture.appIdUsage())
        model.ipas = try CaptureFixture.decode([IpaArtifactDTO].self, from: CaptureFixture.ipas(now: now))
        model.markLoaded(.apps, .files, .appIds, .renewals)
    }

    func tearDown() {
        model.invalidate()
        model.clearPairing()
        CaptureSession.resetPersistedHelperState()
    }

    /// Clears the UserDefaults keys the view model persists. Keychain storage
    /// is never touched because pairing uses the injected credential store.
    static func resetPersistedHelperState() {
        let keys = [
            "backendURL",
            PairingCredentialStorage.baseURLKey,
            "helperToken",
            PairingCredentialStorage.revocationTombstonesKey,
            "serverName",
            "serverVersion",
            "deviceId",
            "selectedAccountId",
            "primarySigningAccountId",
            "selectedDeviceUdid",
            LastKnownAutomaticRenewal.key,
        ]
        for key in keys {
            UserDefaults.standard.removeObject(forKey: key)
        }
    }
}

/// Mirrors the install console chrome around the real `InstallProgressView`.
/// The console sheet itself is private to SidelinkApp.swift.
private struct InstallConsoleCaptureScreen: View {
    let job: InstallJobDetailDTO
    let logs: [InstallJobLogDTO]

    var body: some View {
        NavigationStack {
            ZStack {
                SidelinkBackdrop(accent: .slAccent)
                    .ignoresSafeArea()

                ScrollView {
                    InstallProgressView(
                        job: job,
                        logs: logs,
                        twoFACode: .constant(""),
                        onSubmitTwoFA: {},
                        isSubmitting: false,
                        commandDisabledReason: nil,
                        showsVerboseLogs: true
                    )
                    .padding(.horizontal, 20)
                    .padding(.vertical, 20)
                }
            }
            .navigationTitle("\(job.operationKind.noun) Console")
            .navigationBarTitleDisplayMode(.inline)
        }
    }
}
