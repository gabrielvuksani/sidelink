import XCTest
@testable import SidelinkHelper

/// A made-up computer. It has the setting, and can lose what is sent to it or what it answers.
private actor MadeUpComputer {
    enum Trouble { case none, outOfReach, losesAnswers, turnedOffMeanwhile }
    /// `publicVersion` answers like v0.8.9, which knows the setting but not the newer fields. `noConfig` does not even tell the setting.
    enum Age { case current, publicVersion, noConfig }

    private(set) var isOn = true
    private(set) var bodies: [String: [String]] = [:]
    private var trouble = Trouble.none
    private var age = Age.current

    func set(isOn: Bool? = nil, trouble: Trouble? = nil, age: Age? = nil) {
        self.isOn = isOn ?? self.isOn
        self.trouble = trouble ?? self.trouble
        self.age = age ?? self.age
    }

    func count(_ path: String) -> Int { bodies[path]?.count ?? 0 }

    func respond(to request: URLRequest) throws -> (Data, URLResponse) {
        let path = request.url!.path
        bodies[path, default: []].append(request.httpBody.map { String(decoding: $0, as: UTF8.self) } ?? "")
        // Not one of the errors the phone tries again after, so the tests do not have to wait.
        if trouble == .outOfReach { throw URLError(.badServerResponse) }
        var status = 200
        let json: String
        switch path {
        case "/api/helper/automatic-renewal" where age != .current:
            (status, json) = (404, #"{"ok":false,"error":"Not found"}"#)
        case "/api/helper/automatic-renewal":
            isOn = bodies[path]!.last! == #"{"enabled":true}"#
            if trouble == .losesAnswers {
                // It is gone right after, so the phone cannot look either.
                trouble = .outOfReach
                throw URLError(.timedOut)
            }
            json = #"{"ok":true,"data":{"enabled":\#(isOn)}}"#
        case "/api/helper/config" where age == .noConfig:
            (status, json) = (400, #"{"ok":false,"error":"No"}"#)
        case "/api/helper/config":
            json = #"{"ok":true,"data":{"schedulerEnabled":\#(isOn),"schedulerCheckIntervalMs":1800000,"sourceFeeds":[]}}"#
        case "/api/helper/auto-refresh-states":
            json = #"{"ok":true,"data":[\#(["a", "b"].map { age == .current ? Self.state($0, isOn: isOn) : Self.oldState($0) }.joined(separator: ","))]}"#
        case "/api/helper/refresh" where trouble == .turnedOffMeanwhile:
            (status, json) = (409, #"{"ok":false,"code":"AUTOMATIC_RENEWAL_OFF","error":"Automatic renewal is off, so nothing was done."}"#)
        case "/api/helper/refresh":
            json = #"{"ok":true,"data":{"disposition":"accepted","job":null}}"#
        case "/api/helper/status":
            json = """
            {"ok":true,"now":"2026-07-20T12:00:00.000Z","mode":"test","scheduler":{"running":true,"simulatedNow":"2026-07-20T12:00:00.000Z","autoRefreshThresholdHours":24},
             "installs":[],"devices":[],"helperArtifact":{"available":true,"message":null}}
            """
        case "/api/helper/today":
            json = """
            {"ok":true,"data":{"schemaVersion":1,"jobCommandPreconditionVersion":1,"generatedAt":"2026-07-20T12:00:00.000Z","headline":"","summary":"","actions":[],"operations":[],
             "expiryPressure":[],"expiryHorizonDays":2,"quotaPressure":[],"quotaAvailability":"available","recentOutcomes":[],
             "fleet":{"accounts":{"active":1,"total":1},"devices":{"online":1,"detected":1,"paired":1,"managed":1},"apps":{"active":1,"total":1},"library":{"total":1}},
             "readiness":{"status":"ready","issues":[],"helperPairing":"paired"}}}
            """
        default:
            json = #"{"ok":true,"data":[]}"#
        }
        return (Data(json.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!)
    }

    /// As ab8beb5 sends it: due is due, whatever the setting says, and there is no word about the setting.
    static func oldState(_ id: String, needsRefresh: Bool = true) -> String {
        """
        {"installedAppId":"\(id)","bundleId":"com.example.\(id)","appName":"\(id)","deviceUdid":"device-a","expiresAt":"2026-07-21T12:00:00.000Z","isExpired":false,
         "needsRefresh":\(needsRefresh),"msUntilExpiry":3600000,"refreshInProgress":false,"lastRefreshAt":null,"lastError":null}
        """
    }

    private static func state(_ id: String, isOn: Bool) -> String {
        """
        {"installedAppId":"\(id)","bundleId":"com.example.\(id)","appName":"\(id)","deviceUdid":"device-a","expiresAt":"2026-07-21T12:00:00.000Z","isExpired":false,
         "needsRefresh":\(isOn),"isDue":true,"automaticRenewal":\(isOn),"mayRenewInBackground":\(isOn),"msUntilExpiry":3600000,"refreshInProgress":false,
         "lastRefreshAt":null,"lastError":null,"waitsFor":\(isOn ? "null" : #""owner""#)}
        """
    }
}

@MainActor
final class AutomaticRenewalTests: XCTestCase {
    private let path = "/api/helper/automatic-renewal"
    private var computer = MadeUpComputer()
    private var credentials = LifecyclePairingCredentialStore()
    private var models: [HelperViewModel] = []

    override func setUp() async throws {
        computer = MadeUpComputer()
        credentials = LifecyclePairingCredentialStore()
    }

    override func tearDown() async throws {
        for model in models {
            model.invalidate()
            model.clearPairing()
        }
        models = []
        UserDefaults.standard.removeObject(forKey: LastKnownAutomaticRenewal.key)
    }

    /// The app as it opens on a phone that is paired with the computer.
    private func openApp() -> HelperViewModel {
        let model = HelperViewModel(
            api: APIClient(transport: { [computer] in try await computer.respond(to: $0) }),
            loadStoredPairingIdentity: credentials.load,
            storePairingIdentity: credentials.store,
            revokeStoredPairingIdentity: credentials.revoke,
            startLongLivedServices: false
        )
        if model.currentPairingIdentity() == nil {
            model.backendURL = "https://computer.test"
            XCTAssertTrue(model.replacePairingIdentity(baseURL: "https://computer.test", token: "token"))
        }
        models.append(model)
        return model
    }

    func testTheSwitchChangesTheSettingOfTheComputer() async {
        let model = openApp()
        await model.refreshAllSilently()
        XCTAssertEqual(model.automaticRenewal, true)

        await model.setAutomaticRenewal(false)

        let (isOn, bodies) = await (computer.isOn, computer.bodies[path])
        XCTAssertFalse(isOn)
        XCTAssertEqual(bodies, [#"{"enabled":false}"#], "Only on or off is sent")
        XCTAssertEqual(model.automaticRenewal, false)
        XCTAssertEqual(model.automaticRenewalState, .current)
    }

    func testAChangeMadeElsewhereShowsWithTheNextRead() async {
        let model = openApp()
        await model.refreshAllSilently()
        await computer.set(isOn: false)
        await model.refreshAllSilently()
        XCTAssertEqual(model.automaticRenewal, false)
    }

    func testAChangeWithoutAnAnswerIsNotConfirmedAndNotSentAgain() async {
        let model = openApp()
        await model.refreshAllSilently()
        await computer.set(trouble: .losesAnswers)
        await model.setAutomaticRenewal(false)

        XCTAssertEqual(model.automaticRenewalState, .commandOutcomeUnknown)
        XCTAssertEqual(model.automaticRenewalState.label, "Not confirmed")
        XCTAssertEqual(model.automaticRenewal, true, "The switch does not pretend that it worked")

        await model.setAutomaticRenewal(false)
        await model.refreshAllSilently()
        XCTAssertEqual(model.automaticRenewalState, .commandOutcomeUnknown)
        var sent = await computer.count(path)
        XCTAssertEqual(sent, 1)

        // The computer had it all along.
        await computer.set(trouble: MadeUpComputer.Trouble.none)
        await model.refreshAllSilently()
        XCTAssertEqual(model.automaticRenewal, false)
        XCTAssertEqual(model.automaticRenewalState, .current)
        sent = await computer.count(path)
        XCTAssertEqual(sent, 1)
    }

    func testAnOlderComputerThatCannotDoThisSaysSo() async {
        let model = openApp()
        await model.refreshAllSilently()
        await computer.set(age: .publicVersion)
        await model.setAutomaticRenewal(false)
        XCTAssertEqual(model.automaticRenewal, true)
        XCTAssertEqual(model.automaticRenewalState, .current)
        // Beside the switch, and not also at the end of a long page.
        XCTAssertTrue(model.automaticRenewalRefusal?.contains("too old") == true, model.automaticRenewalRefusal ?? "none")
        XCTAssertNil(model.errorMessage)
    }

    func testARefusalGoesWithTheNextLookOrTheNextTry() async {
        let model = openApp()
        await model.refreshAllSilently()
        await computer.set(age: .publicVersion)
        await model.setAutomaticRenewal(false)
        XCTAssertNotNil(model.automaticRenewalRefusal)
        await model.refreshAllSilently()
        XCTAssertNil(model.automaticRenewalRefusal)

        await model.setAutomaticRenewal(false)
        XCTAssertNotNil(model.automaticRenewalRefusal)
        await computer.set(age: .current)
        await model.setAutomaticRenewal(false)
        XCTAssertNil(model.automaticRenewalRefusal)
        XCTAssertEqual(model.automaticRenewal, false)
    }

    func testOutOfReachTheSwitchShowsWhatThePhoneKnewLast() async {
        await computer.set(isOn: false)
        await openApp().refreshAllSilently()
        await computer.set(trouble: .outOfReach)

        let reopened = openApp()
        await reopened.refreshAllSilently()
        XCTAssertEqual(reopened.automaticRenewal, false)
        XCTAssertEqual(reopened.automaticRenewalState.label, "May be out of date")

        await reopened.setAutomaticRenewal(true)
        let sent = await computer.count(path)
        XCTAssertEqual(sent, 0)
        XCTAssertEqual(reopened.automaticRenewal, false)
        XCTAssertEqual(reopened.automaticRenewalState, .lastKnown, "Nothing was sent, so nothing is in doubt")
    }

    // MARK: - In the background

    private func runInBackground() async -> (succeeded: Bool, notices: [String]) {
        let notices = LifecycleBackgroundNotificationCenter()
        let coordinator = BackgroundRefreshCoordinator(
            api: APIClient(transport: { [computer] in try await computer.respond(to: $0) }),
            notificationCenter: notices,
            loadStoredPairingIdentity: credentials.load,
            revokeStoredPairingIdentity: credentials.revoke
        )
        return await (coordinator.performRefreshCycle(), notices.addedIdentifiers())
    }

    func testTheBackgroundAsksForNothingWhileItIsOff() async {
        _ = openApp()
        await computer.set(isOn: false)
        let (succeeded, notices) = await runInBackground()
        XCTAssertTrue(succeeded)
        XCTAssertEqual(notices, [])
        let asked = await computer.count("/api/helper/refresh")
        XCTAssertEqual(asked, 0)

        // Away from home nobody wants to hear that apps may not be renewed.
        await computer.set(trouble: .outOfReach)
        let away = await runInBackground()
        XCTAssertEqual(away.notices, [])
    }

    func testTheBackgroundStopsWhenItGoesOffMeanwhile() async {
        _ = openApp()
        await computer.set(trouble: .turnedOffMeanwhile)
        let (succeeded, notices) = await runInBackground()
        XCTAssertTrue(succeeded, "A refusal is not a failure")
        XCTAssertEqual(notices, [])
        let asked = await computer.bodies["/api/helper/refresh"]
        XCTAssertEqual(asked?.count, 1, "The second app is not asked for any more")
        XCTAssertTrue(asked?.first?.contains(#""inBackground":true"#) == true)
    }

    func testTheBackgroundGoesByTheSettingOfAnOlderComputer() async {
        _ = openApp()
        await computer.set(isOn: false, age: .publicVersion)
        let off = await runInBackground()
        XCTAssertTrue(off.succeeded)
        XCTAssertEqual(off.notices, [])
        var asked = await computer.count("/api/helper/refresh")
        XCTAssertEqual(asked, 0, "Its list says that both apps are due, and only its config says that it is off")

        // It does not say so this time, so what it said last counts.
        await computer.set(age: .noConfig)
        let silent = await runInBackground()
        XCTAssertTrue(silent.succeeded)
        XCTAssertEqual(silent.notices, [])
        asked = await computer.count("/api/helper/refresh")
        XCTAssertEqual(asked, 0)

        await computer.set(isOn: true, age: .publicVersion)
        let on = await runInBackground()
        XCTAssertEqual(on.notices.count, 1)
        asked = await computer.count("/api/helper/refresh")
        XCTAssertEqual(asked, 2)

        await computer.set(age: .noConfig)
        _ = await runInBackground()
        asked = await computer.count("/api/helper/refresh")
        XCTAssertEqual(asked, 4, "It was on, so it still is")
    }

    func testTheBackgroundAsksForNothingWhenNobodyEverSaidThatItIsOn() async {
        _ = openApp()
        await computer.set(age: .noConfig)
        let (succeeded, notices) = await runInBackground()
        XCTAssertFalse(succeeded)
        XCTAssertEqual(notices.count, 1, "The apps may expire, so the person hears that nobody asked")
        let asked = await computer.count("/api/helper/refresh")
        XCTAssertEqual(asked, 0)
    }

    func testInstalledSaysByHandForAnOlderComputerThatIsOff() async throws {
        let state = try JSONDecoder().decode(AutoRefreshStateDTO.self, from: Data(MadeUpComputer.oldState("a", needsRefresh: false).utf8))
        XCTAssertEqual(RenewalCondition(state, stop: nil, automaticRenewal: false), .byHand)
        XCTAssertEqual(RenewalCondition(state, stop: nil, automaticRenewal: true), .healthy)
        XCTAssertEqual(RenewalCondition(state, stop: nil, automaticRenewal: nil), .healthy)
        let due = try JSONDecoder().decode(AutoRefreshStateDTO.self, from: Data(MadeUpComputer.oldState("a").utf8))
        XCTAssertEqual(RenewalCondition(due, stop: nil, automaticRenewal: false), .due)
    }

    func testTheBackgroundRenewsAgainWhenItIsOn() async {
        _ = openApp()
        await computer.set(isOn: false)
        _ = await runInBackground()
        await computer.set(isOn: true)
        let (_, notices) = await runInBackground()
        XCTAssertEqual(notices.count, 1)
        let asked = await computer.count("/api/helper/refresh")
        XCTAssertEqual(asked, 2)
    }
}
