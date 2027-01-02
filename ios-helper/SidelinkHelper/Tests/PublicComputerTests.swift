import SwiftUI
import XCTest
@testable import SidelinkHelper

@MainActor
final class PublicComputerTests: XCTestCase {
    private let credentials = LifecyclePairingCredentialStore()
    private var models: [HelperViewModel] = []
    private let url = "http://127.0.0.1:4010"

    override func setUp() async throws {
        UserDefaults.standard.removeObject(forKey: UnansweredOrders.storageKey)
        UserDefaults.standard.removeObject(forKey: BackgroundRefreshCoordinator.toldToUpdateKey)
    }

    override func tearDown() async throws {
        for model in models {
            model.invalidate()
            model.clearPairing()
        }
    }

    private func openApp(_ computer: PublicComputer) -> HelperViewModel {
        let model = HelperViewModel(
            api: APIClient(transport: { try await computer.handle($0) }),
            sseClient: LifecycleSSEStream(),
            loadStoredPairingIdentity: credentials.load,
            storePairingIdentity: credentials.store,
            revokeStoredPairingIdentity: credentials.revoke,
            startLongLivedServices: false
        )
        model.replacePairingIdentity(baseURL: url, token: "test-token")
        models.append(model)
        return model
    }

    private func texts(_ screen: some View) async throws -> [String] {
        let reader = try ScreenReader(screen)
        defer { reader.close() }
        try await reader.settle()
        return reader.texts(withButtons: true)
    }

    func testThePairingStaysAndTodayAsksForTheUpdate() async throws {
        for hasLogin in [true, false] {
            let model = openApp(try PublicComputer(hasLogin: hasLogin))
            await model.refreshAll()
            XCTAssertTrue(model.isPaired, "An address that is not there says nothing about the pairing")
            XCTAssertEqual(model.computer, .tooOld)
            XCTAssertEqual(model.hostConnectionLabel, "Update needed")
            XCTAssertEqual(model.installedApps.map(\.appName), ["Made-Up App"], "What it knows is still here")
            XCTAssertEqual(model.ipas.count, 1)
            XCTAssertNil(model.loadProblem)

            let today = try await texts(TodayTab(model: model, onNavigate: { _ in }))
            XCTAssertTrue(today.contains { $0.contains("Update SideLink on Your Computer") && $0.contains("pull down to refresh") }, "\(today)")
            XCTAssertFalse(today.contains { $0.contains("same network") || $0.contains("Can't reach") || $0.contains("Pair with") }, "\(today)")
        }
    }

    func testActivityDoesNotCallItOutOfReach() async throws {
        let model = openApp(try PublicComputer(hasLogin: true))
        await model.refreshAll()
        await model.refreshOperationActivity()
        XCTAssertEqual(model.computer, .tooOld)
        XCTAssertEqual(model.activityError, HelperViewModel.updateTheComputer)
    }

    func testTheWordsOfActivityDoNotCallItOutOfReachEither() async throws {
        let model = openApp(try PublicComputer(hasLogin: true))
        await model.refreshAll()
        let activity = try await texts(NavigationStack { ActivityView(model: model) })
        XCTAssertEqual(activity.filter { $0.contains("too old") }.count, 1, "Once is enough: \(activity)")
        XCTAssertFalse(activity.contains("Try Again"), "That cannot help: \(activity)")
        XCTAssertFalse(activity.contains { $0.contains("same network") || $0.contains("could not reach") }, "\(activity)")
    }

    /// The form that tells SideLink from everything else. Every answer of the old version has it.
    func testTheOldVersionIsNoStranger() async throws {
        let said = try await PublicComputer(hasLogin: true).everythingItSaid()
        XCTAssertGreaterThan(said.count, 15)
        for (what, body) in said {
            XCTAssertNoThrow(try JSONDecoder().decode(HelperCommandErrorEnvelope.self, from: body), what)
        }
    }

    /// Somebody quits SideLink there to update it, or leaves the house.
    func testAwayItIsNotSaidToAnswer() async throws {
        let computer = try PublicComputer(hasLogin: true)
        let model = openApp(computer)
        await model.refreshAll()
        await model.refreshOperationActivity()
        XCTAssertEqual(model.computer, .tooOld)
        XCTAssertNil(model.activityProblem, "The top says it already")

        await computer.goAway()
        for look in [{ await model.refreshAll() }, { await model.refreshOperationActivity() }, { _ = await model.refreshDailyOperations() }] as [@MainActor () async -> Void] {
            await look()
            XCTAssertEqual(model.computer, .notReached)
            XCTAssertEqual(model.todayNotice.title, "Can't reach your computer")
            XCTAssertEqual(model.todayMissing.detail, "SideLink could not reach your computer. Pull down to refresh when your computer is on and on the same network.")
            XCTAssertEqual(model.activityNotice.title, "Out of reach")
        }
        XCTAssertEqual(model.activityProblem, "SideLink could not reach your computer.")
        XCTAssertEqual(model.loadProblem, "SideLink could not reach your computer.")

        // It is as old as before, and a list that answers first does not make it new.
        await computer.comeBack()
        let identity = try XCTUnwrap(model.currentPairingIdentity())
        _ = await model.readAccounts(for: identity)
        XCTAssertEqual(model.computer, .tooOld)
    }

    /// It was updated there, as it really happens: SideLink is old, then away, then new. Whatever somebody does first on
    /// the phone, it notices. `seesItAway` is whether the phone asked for something in between.
    func testWhateverComesFirstNoticesTheUpdate() async throws {
        let ways: [(String, @MainActor (HelperViewModel) async -> Void)] = [
            ("Activity", { await $0.refreshOperationActivity() }),
            ("Today", { await $0.refreshAll() }),
            ("Ask Now", { await $0.lookForUnansweredOrders() }),
            ("a press", { _ = await $0.requireCurrentHostAuthority(for: "renew") }),
            ("the switch", { await $0.setAutomaticRenewal(true) }),
        ]
        for hasTasks in [true, false] { for seesItAway in [true, false] { for (way, look) in ways {
            let what = "\(way), tasks: \(hasTasks), saw it away: \(seesItAway)"
            let computer = try PublicComputer(hasLogin: true)
            if !hasTasks { await computer.hasNoTasks() }
            let model = openApp(computer)
            await model.refreshAll()
            XCTAssertEqual(model.computer, .tooOld, what)
            let order = UnansweredOrder(key: "k", pairingId: try XCTUnwrap(model.currentPairingIdentity()?.id), work: .renewal(appId: "app"), appName: "Made-Up App", deviceName: "")
            _ = try? await UnansweredOrders.send(order) { _ in throw URLError(.badServerResponse) }
            await computer.goAway()
            if seesItAway {
                await model.refreshOperationActivity()
                XCTAssertEqual(model.computer, .notReached, what)
            }
            await computer.update()
            await look(model)
            XCTAssertEqual(model.computer, .answers, what)
            await model.refreshOperationActivity()
            XCTAssertEqual(model.activityNotice.title, "Up to date", what)
            UserDefaults.standard.removeObject(forKey: UnansweredOrders.storageKey)
        } } }
    }

    /// The look stops before it comes to Today, which would have said that it is new.
    func testALookThatStopsHalfwayNoticesTheUpdateToo() async throws {
        let computer = try PublicComputer(hasLogin: true)
        let model = openApp(computer)
        await model.refreshAll()
        await computer.update()
        await computer.refuse("ipas")
        await model.refreshAll()
        XCTAssertEqual(model.computer, .answers)
        XCTAssertEqual(model.loadProblem, "Not now.")
    }

    /// Nothing was ever installed from it, so its empty list can be read. It is too old all the same.
    func testWithoutTasksItIsNotUpToDateEither() async throws {
        let computer = try PublicComputer(hasLogin: true)
        await computer.hasNoTasks()
        let model = openApp(computer)
        await model.refreshAll()
        await model.refreshOperationActivity()
        XCTAssertEqual(model.activityNotice.title, "SideLink there is too old")
        XCTAssertFalse(model.activityShowsThatItIsEmpty)
        await computer.goAway()
        await model.refreshOperationActivity()
        XCTAssertEqual(model.activityNotice.detail, "Your computer has not answered since.")
    }

    func testItsSwitchCannotBeUsedFromHereAndSaysWhy() async throws {
        let model = openApp(try PublicComputer(hasLogin: true))
        await model.refreshAll()
        XCTAssertEqual(model.automaticRenewal, true, "It renews by itself, and says so")
        let doubt = try XCTUnwrap(model.automaticRenewalDoubt)
        XCTAssertEqual(doubt.label, "Update needed")
        XCTAssertEqual(doubt.words, "SideLink on your computer is too old to change this from here. Change it there, or update it.")
    }

    func testTheCardOfTheSwitchPromisesNothing() async throws {
        let model = openApp(try PublicComputer(hasLogin: true))
        await model.refreshAll()
        let reader = try ScreenReader(AutomaticRenewalCard(model: model, askEveryMinutes: .constant(30)))
        defer { reader.close() }
        try await reader.settle()
        let card = reader.texts()
        XCTAssertTrue(card.contains { $0.contains("Update needed") }, "\(card)")
        XCTAssertFalse(card.contains { $0.contains("This device asks") }, "\(card)")
        XCTAssertEqual(reader.canBeUsed("Renew Apps Automatically"), false, "\(card)")

        // With one of today it can be used, and the phone asks by itself.
        model.lastQuestionEnded(.answers)
        try await reader.settle()
        XCTAssertTrue(reader.texts().contains { $0.contains("This device asks") })
        XCTAssertEqual(reader.canBeUsed("Renew Apps Automatically"), true)
    }

    /// From now on a computer says 404 for what it does not have. For this app that is the same.
    func testA404MeansTheSame() async throws {
        let computer = try PublicComputer(hasLogin: true)
        try await computer.sayMissing(404, #"{"ok":false,"code":"UNKNOWN_ADDRESS","error":"SideLink on your computer does not have this. Update SideLink on both."}"#)
        let model = openApp(computer)
        await model.refreshAll()
        XCTAssertTrue(model.isPaired)
        XCTAssertEqual(model.computer, .tooOld)
        await model.triggerRefresh(installId: "app")
        XCTAssertEqual(model.errorMessage, HelperViewModel.updateTheComputer)
        let commands = await computer.commands()
        XCTAssertEqual(commands, [])
    }

    func testNothingIsStartedThere() async throws {
        let computer = try PublicComputer(hasLogin: true)
        let model = openApp(computer)
        await model.refreshAll()
        model.setPrimarySigningAccount(try XCTUnwrap(model.accounts.first?.id), showConfirmation: false)
        model.selectedDeviceUdid = "device"
        let presses: [(String, @MainActor () async -> Void)] = [
            ("Install", { await model.startInstall(of: model.ipas[0]) }),
            ("Renew", { await model.triggerRefresh(installId: "app") }),
            ("Renew All", { await model.refreshAllApps() }),
            ("Remove the account", { await model.askToRemove(model.accounts[0]) }),
            ("the switch", { await model.setAutomaticRenewal(false) }),
        ]
        for (what, press) in presses {
            model.errorMessage = nil
            await press()
            XCTAssertEqual(model.errorMessage, HelperViewModel.updateTheComputer, what)
        }
        let commands = await computer.commands()
        XCTAssertEqual(commands, [])
        XCTAssertTrue(model.isPaired)
        XCTAssertEqual(UnansweredOrders.of(pairingId: credentials.load()?.id), [])
    }

    /// Everything the phone asks for that this version does not have.
    func testWhatIsNewerIsMissingAndNotAnEndOfThePairing() async throws {
        for hasLogin in [true, false] {
            let computer = try PublicComputer(hasLogin: hasLogin)
            let api = APIClient(transport: { try await computer.handle($0) })
            let reads: [(String, () async throws -> Void)] = [
                ("today", { _ = try await api.fetchDailyOperations(baseURL: self.url, token: "test-token") }),
                ("by key", { _ = try await api.findInstallJob(baseURL: self.url, token: "test-token", key: "k") }),
                ("removal", { _ = try await api.describeRemoval(baseURL: self.url, token: "test-token", accountId: "x") }),
            ]
            for (what, ask) in reads {
                do {
                    try await ask()
                    XCTFail(what)
                } catch HelperAPIError.notFound {
                } catch { XCTFail("\(what): \(error)") }
            }
            do {
                _ = try await api.setAutomaticRenewal(baseURL: url, token: "test-token", isOn: true)
                XCTFail("the switch")
            } catch HelperAPIError.commandRejected(let status, _, _) {
                XCTAssertEqual(status, 404)
            }
        }
    }

    func testAPhoneItDoesNotKnowIsStillTold() async throws {
        let computer = try PublicComputer(hasLogin: true)
        let model = openApp(computer)
        await model.refreshAll()
        await computer.forgetThePhone()
        await model.refreshDailyOperations()
        XCTAssertFalse(model.isPaired)
    }

    func testAnOrderFromBeforeCannotBeAskedFor() async throws {
        let model = openApp(try PublicComputer(hasLogin: true))
        let pairing = try XCTUnwrap(model.currentPairingIdentity()?.id)
        let order = UnansweredOrder(key: "k", pairingId: pairing, work: .renewal(appId: "app"), appName: "Made-Up App", deviceName: "")
        _ = try? await UnansweredOrders.send(order) { _ in throw URLError(.badServerResponse) }
        await model.lookForUnansweredOrders()
        XCTAssertTrue(model.isPaired)
        XCTAssertEqual(model.unansweredOrders.map { model.standing(of: $0).words(for: $0) }, [
            "SideLink on your computer is too old to say whether it got this. Look at your device and in Installed before you start it again.",
        ])
    }

    /// It takes a request in the background for a press, also while automatic renewal is off there, and does the same key twice.
    func testTheBackgroundLeavesItAlone() async throws {
        let computer = try PublicComputer(hasLogin: true)
        _ = openApp(computer)
        LastKnownAutomaticRenewal.save(true, pairingIdentityID: try XCTUnwrap(credentials.load()?.id))
        var heard: [[String]] = []
        for _ in 1 ... 2 {
            let notices = LifecycleBackgroundNotificationCenter()
            let coordinator = BackgroundRefreshCoordinator(
                api: APIClient(transport: { try await computer.handle($0) }),
                notificationCenter: notices,
                loadStoredPairingIdentity: credentials.load,
                revokeStoredPairingIdentity: credentials.revoke
            )
            let succeeded = await coordinator.performRefreshCycle()
            XCTAssertTrue(succeeded)
            heard.append(await notices.words)
            XCTAssertEqual(coordinator.latestAttemptSummary()?.words, "Nothing was asked for. Update SideLink on your computer first.")
        }
        XCTAssertEqual(heard, [["SideLink on your computer is too old to be asked from here. Update it there."], []], "Once is enough")
        let commands = await computer.commands()
        XCTAssertEqual(commands, [])
    }
}
