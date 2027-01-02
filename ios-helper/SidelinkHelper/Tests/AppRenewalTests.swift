import XCTest
@testable import SidelinkHelper

/// What the phone says about an app it cannot renew, one that is due and one that is fine.
final class AppRenewalTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_798_000_000)

    private func app(_ id: String, endsIn hours: Double, renewals: Int = 0, extra: String = "") throws -> InstalledAppDTO {
        let format = ISO8601DateFormatter()
        format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let end = format.string(from: now.addingTimeInterval(hours * 3_600))
        return try JSONDecoder().decode(InstalledAppDTO.self, from: Data("""
        {"id":"\(id)","status":"active","bundleId":"com.example.\(id)","originalBundleId":"com.example.\(id)","appName":"\(id)",
         "deviceUdid":"phone","accountId":"account","installedAt":"2026-01-01T00:00:00.000Z","expiresAt":"\(end)","refreshCount":\(renewals)\(extra)}
        """.utf8))
    }

    private func state(_ extra: String = "", needsRefresh: Bool = true, running: Bool = false) throws -> AutoRefreshStateDTO {
        try JSONDecoder().decode(AutoRefreshStateDTO.self, from: Data("""
        {"installedAppId":"a","bundleId":"com.example.a","appName":"a","deviceUdid":"phone","expiresAt":"2026-12-22T00:00:00.000Z",
         "isExpired":false,"needsRefresh":\(needsRefresh),"msUntilExpiry":1,"refreshInProgress":\(running)\(extra)}
        """.utf8))
    }

    private func due(_ id: String, expired: Bool = false, renewing: Bool = false) throws -> DailyOperationsExpiryDTO {
        try JSONDecoder().decode(DailyOperationsExpiryDTO.self, from: Data("""
        {"installedAppId":"\(id)","appName":"\(id)","deviceName":"Phone","expiresAt":"2026-12-22T00:00:00.000Z","daysRemaining":1,
         "expired":\(expired),"recoveryInFlight":\(renewing),"target":{"kind":"installed_app"}}
        """.utf8))
    }

    private func tracked(_ app: InstalledAppDTO, _ due: DailyOperationsExpiryDTO?) -> TodayAppExpiry? {
        TodayAppExpiry.list(installedApps: [app], expiryPressure: due.map { [$0] } ?? [], deviceNames: [:], now: now).first
    }

    func testHowOftenAnAppWasRenewedIsSaidInWordsAndNotAtAllWhenItNeverWas() throws {
        XCTAssertEqual(try [0, 1, 3].map { try app("a", endsIn: 20, renewals: $0).renewalsText }, [nil, "Renewed once", "Renewed 3 times"])
    }

    func testAnAppSaysWhatItsOwnerHasToDo() throws {
        let review = try app("review", endsIn: 20, extra: #","renewalRepairRequired":true,"sourceFileMissing":false"#)
        XCTAssertEqual(review.renewalStop, .review)
        XCTAssertTrue(RenewalStop.review.instruction.contains("choose Review renewal settings"))

        let file = try app("file", endsIn: 20, extra: #","renewalRepairRequired":true,"sourceFileMissing":true"#)
        XCTAssertEqual(file.renewalStop, .missingFile)
        XCTAssertTrue(RenewalStop.missingFile.instruction.contains("upload the same file again"))

        // Also for a reason this version of the phone app does not know, and for a day when nothing is due.
        for reason in ["account-gone", "other-team", "unclear-team", "something-new"] {
            let again = try app("again", endsIn: 120, extra: #","renewalRepairRequired":false,"sourceFileMissing":false,"mustInstallAgain":"\#(reason)","installAgainText":"What helps.""#)
            XCTAssertEqual(again.renewalStop, .installAgain, reason)
            XCTAssertEqual(again.renewalWords(nil), "What helps.", reason)
            XCTAssertEqual(tracked(again, try due("again"))?.canRenewNow, false, reason)
            XCTAssertFalse(again.deactivationQuestion(on: "Phone").contains("you can put the app back later"), reason)
        }
        XCTAssertNil(try app("can-renew", endsIn: 20, extra: #","mustInstallAgain":null,"installAgainText":null"#).renewalStop)

        XCTAssertNil(try app("fine", endsIn: 20, extra: #","renewalRepairRequired":false,"sourceFileMissing":false"#).renewalStop)
        XCTAssertEqual(try app("older-computer", endsIn: 20, extra: #","renewalRepairRequired":true"#).renewalStop, .review)
        XCTAssertNil(try app("oldest-computer", endsIn: 20).renewalStop)
    }

    func testRenewNowIsOnlyForAppsThatCanBeRenewed() throws {
        let review = #","renewalRepairRequired":true"#
        XCTAssertEqual(tracked(try app("a", endsIn: 20), try due("a"))?.canRenewNow, true)
        XCTAssertEqual(tracked(try app("a", endsIn: -1), try due("a", expired: true))?.canRenewNow, true)
        XCTAssertEqual(tracked(try app("a", endsIn: 20, extra: review), try due("a"))?.canRenewNow, false)
        XCTAssertEqual(tracked(try app("a", endsIn: -1, extra: review), try due("a", expired: true))?.canRenewNow, false)
        XCTAssertEqual(tracked(try app("a", endsIn: 20), try due("a", renewing: true))?.canRenewNow, false)
        XCTAssertEqual(tracked(try app("a", endsIn: 120), nil)?.canRenewNow, false)
    }

    func testAnAppThatWaitsForItsOwnerIsNotCalledHealthyOrScheduled() throws {
        let state = try state(needsRefresh: false)
        XCTAssertEqual(RenewalCondition(state, stop: nil), .healthy)
        XCTAssertEqual(RenewalCondition(state, stop: .review), .needsOwner)
        XCTAssertEqual(RenewalCondition(state, stop: .review).schedule, "Stopped")
    }

    func testARenewalThatWaitsForACertificateOrASignInIsNotCalledScheduled() throws {
        for (waitsFor, stop) in [("certificate", RenewalStop.certificate), ("unlock", .unlock), ("sign-in", .signIn)] {
            XCTAssertEqual(try state(#","waitsFor":"\#(waitsFor)""#).stop, stop)
            for lastError in ["null", #""Replace the certificate on your computer.""#] {
                let waiting = RenewalCondition(try state(#","isDue":true,"waitsFor":"\#(waitsFor)","lastError":\#(lastError)"#), stop: nil)
                XCTAssertEqual(waiting, .needsOwner, "\(waitsFor), \(lastError)")
                XCTAssertEqual(waiting.schedule, "Stopped")
            }
        }
        XCTAssertTrue(RenewalStop.certificate.instruction.contains("go to Apple Account and replace the certificate"))
        XCTAssertTrue(RenewalStop.signIn.instruction.contains("Sign in to Apple again"))
        XCTAssertTrue(RenewalStop.unlock.instruction.contains("Unlock it at iforgot.apple.com"))

        // The next try after a failure comes by itself, and so does a renewal once the phone is back.
        let failed = RenewalCondition(try state(#","isDue":true,"waitsFor":"retry","lastError":"The last renewal did not work.""#), stop: nil)
        XCTAssertEqual(failed.schedule, "Scheduled")
        for waitsFor in ["phone", "sign-in-pause", "certificate-retry", "old-certificate"] {
            XCTAssertEqual(RenewalCondition(try state(#","isDue":true,"waitsFor":"\#(waitsFor)""#), stop: nil), .due, waitsFor)
        }
        XCTAssertEqual(RenewalCondition(try state(#","isDue":true,"waitsFor":null"#, running: true), stop: nil), .running)
    }

    func testTheCardSaysOnceWhatHappensNext() throws {
        let words = "SideLink asks Apple for a new certificate again at 2:05 PM."
        let fine = try app("a", endsIn: 20)
        // The app may wait for the first time, or have failed: the computer decides that there is something to say.
        for lastError in ["null", #""The last renewal did not work.""#] {
            let waiting = try state(#","isDue":true,"waitsFor":"certificate-retry","nextStep":"\#(words)","lastError":\#(lastError)"#)
            XCTAssertEqual(fine.renewalWords(waiting), words)
        }
        let ended = try app("a", endsIn: 20, extra: #","certificateEndedAt":"2026-12-22T00:00:00.000Z""#)
        XCTAssertEqual(ended.renewalWords(try state(#","isDue":true,"waitsFor":"retry","nextStep":"SideLink tries again at 2:05 PM.""#)), "SideLink tries again at 2:05 PM.")
        // What only the owner can do comes with the way there, and an older computer says no next step.
        XCTAssertEqual(fine.renewalWords(try state(#","waitsFor":"sign-in","nextStep":"Sign in to Apple again so SideLink can renew it.""#)), RenewalStop.signIn.instruction)
        let later = "Sign in to Apple again after 7:25 PM so SideLink can renew it."
        XCTAssertEqual(fine.renewalWords(try state(#","waitsFor":"sign-in","nextTryAt":"2026-12-31T19:25:00.000Z","nextStep":"\#(later)""#)), later)
        XCTAssertEqual(fine.renewalWords(try state(#","waitsFor":"certificate""#)), RenewalStop.certificate.instruction)
        XCTAssertNil(fine.renewalWords(try state(needsRefresh: false)))
        XCTAssertNil(fine.renewalWords(nil))
    }

    func testNothingIsPromisedWhileAutomaticRenewalIsOff() throws {
        let fine = RenewalCondition(try state(#","isDue":false,"automaticRenewal":false"#, needsRefresh: false), stop: nil)
        XCTAssertEqual(fine, .byHand)
        XCTAssertEqual(fine.text, "Automatic renewal is off")
        // `needsRefresh` is false while it is off, so that older phone apps renew nothing.
        XCTAssertEqual(RenewalCondition(try state(#","isDue":true,"automaticRenewal":false"#, needsRefresh: false), stop: nil), .due)
        XCTAssertEqual(RenewalCondition(try state(#","isDue":false,"automaticRenewal":true"#, needsRefresh: false), stop: nil), .healthy)
    }

    func testAnAppWithoutItsCertificateIsNeverUpToDate() throws {
        let ended = try app("a", endsIn: 144, extra: #","certificateEndedAt":"2026-12-22T00:00:00.000Z""#)
        XCTAssertTrue(ended.mayNotOpen)
        XCTAssertEqual(tracked(ended, nil)?.status, .mayNotOpen)
        XCTAssertEqual(tracked(ended, try due("a"))?.canRenewNow, true)
        XCTAssertEqual(tracked(ended, try due("a", renewing: true))?.status, .renewing)

        let list = TodayAppExpiry.list(installedApps: [try app("soon", endsIn: 1), ended], expiryPressure: [], deviceNames: [:], now: now)
        XCTAssertEqual(list.map(\.id), ["a", "soon"])

        // An older computer does not say, and its answer still reads.
        XCTAssertFalse(try app("b", endsIn: 144).mayNotOpen)
        XCTAssertFalse(try app("b", endsIn: 144, extra: #","certificateEndedAt":null"#).mayNotOpen)
    }

    func testARevokedCertificateIsNeverCalledValid() throws {
        func certificate(endsIn days: Double, revoked: Bool = false, extra: String = "") throws -> HelperCertificateDTO {
            let end = ISO8601DateFormatter().string(from: now.addingTimeInterval(days * 86_400))
            return try JSONDecoder().decode(HelperCertificateDTO.self, from: Data("""
            {"id":"c","accountId":"a","teamId":"T","serialNumber":"1","commonName":"c","expiresAt":"\(end)","revokedAt":\(revoked ? #""2026-12-22T00:00:00.000Z""# : "null"),"createdAt":""\(extra)}
            """.utf8))
        }
        XCTAssertEqual(try certificate(endsIn: 300).health(at: now), .valid)
        XCTAssertEqual(try certificate(endsIn: 300, revoked: true).health(at: now), .revoked)
        XCTAssertEqual(try certificate(endsIn: 5).health(at: now), .expiring)
        XCTAssertEqual(try certificate(endsIn: 6.99).health(at: now), .expiring)
        XCTAssertEqual(try certificate(endsIn: 7.01).health(at: now), .valid)
        XCTAssertEqual(try certificate(endsIn: -1).health(at: now), .expired)

        // One that SideLink cannot see at Apple. An older computer does not say, as above.
        let unseen = #","notSeenSince":"2026-12-22T00:00:00.000Z""#
        XCTAssertEqual(try certificate(endsIn: 300, extra: unseen).health(at: now), .notSeen)
        XCTAssertEqual(try certificate(endsIn: 5, extra: unseen).health(at: now), .notSeen)
        XCTAssertEqual(try certificate(endsIn: -1, extra: unseen).health(at: now), .expired)
        XCTAssertEqual(try certificate(endsIn: 300, revoked: true, extra: unseen).health(at: now), .revoked)
        XCTAssertEqual(try certificate(endsIn: 300, extra: #","notSeenSince":null"#).health(at: now), .valid)
    }

    func testABuildNumberIsNeverShownAsAVersion() throws {
        XCTAssertEqual(try app("a", endsIn: 20, extra: #","appVersion":"2.2","installedBuild":"41""#).versionText, "v2.2")
        XCTAssertEqual(try app("a", endsIn: 20, extra: #","appVersion":"","installedBuild":"41""#).versionText, "Build 41, version unknown")
        XCTAssertNil(try app("a", endsIn: 20, extra: #","appVersion":"""#).versionText)
    }

    func testTheRenewalWindowIsSaidAsItIsSet() throws {
        func snapshot(_ window: String) throws -> DailyOperationsSnapshotDTO {
            try JSONDecoder().decode(DailyOperationsSnapshotDTO.self, from: Data("""
            {"schemaVersion":1,"generatedAt":"2026-12-22T00:00:00.000Z","headline":"","summary":"","actions":[],"operations":[],"expiryPressure":[],
             "expiryHorizonDays":2,\(window)"quotaPressure":[],"quotaAvailability":"unknown","recentOutcomes":[],
             "fleet":{"accounts":{"active":1,"total":1},"devices":{"online":1,"detected":1,"paired":1,"managed":1},"apps":{"active":1,"total":1},"library":{"total":1}},
             "readiness":{"status":"ready","issues":[],"helperPairing":"paired"}}
            """.utf8))
        }
        for (hours, words) in [(1.0, "1 hour"), (25, "25 hours"), (48, "2 days"), (1.5, "1 hour 30 minutes")] {
            let today = try snapshot(#""renewalWindowMs":\#(Int(hours * 3_600_000)),"#)
            XCTAssertEqual(today.renewalWindowText, words)
            XCTAssertEqual(today.renewalWindow, hours * 3_600)
        }
        XCTAssertEqual(try snapshot("").renewalWindowText, "2 days", "An older computer sends whole days")
    }

    func testTheBackgroundLeavesTheComputersOwnWaitAlone() throws {
        for (waitsFor, mayRenew) in [("null", true), (#""owner""#, false), (#""certificate""#, false), (#""retry""#, false), (#""certificate-retry""#, false), (#""sign-in""#, false), (#""phone""#, false)] {
            XCTAssertEqual(try state(#","waitsFor":\#(waitsFor)"#).asksInBackground, mayRenew, waitsFor)
        }
        XCTAssertTrue(try state().asksInBackground, "An older computer does not say")
        XCTAssertFalse(try state(#","mayRenewInBackground":false"#).asksInBackground, "The computer decides")
        XCTAssertFalse(try state(needsRefresh: false).asksInBackground)
        XCTAssertFalse(try state(running: true).asksInBackground)
    }

    func testTheTabNumberReadsTheDatesTheComputerSends() throws {
        XCTAssertTrue(try app("a", endsIn: 20).ends(within: 86_400, of: now))
        XCTAssertFalse(try app("a", endsIn: 30).ends(within: 86_400, of: now))
    }

    func testARenewalAfterAReviewIsCalledARenewal() {
        XCTAssertEqual(InstallOperationKind.repair.noun, "Renewal")
    }
}
