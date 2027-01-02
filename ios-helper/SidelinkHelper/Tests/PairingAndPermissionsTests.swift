import AVFoundation
import SwiftUI
import XCTest
@testable import SidelinkHelper

@MainActor
final class PairingAndPermissionsTests: XCTestCase {
    private let computer = StandInComputer()
    private let paired = StandInComputer.Answer.data(#"{"token":"fresh-token","serverName":"Studio Mac","serverVersion":"2"}"#)
    private let pairing = "POST /api/system/pair"
    private let qrCode = #"{"code":"123456","backendUrl":"http://127.0.0.1:4010"}"#

    // MARK: - A code works once

    func testOneScanSendsTheCodeOnce() async throws {
        await computer.answer(pairing, paired, .refusal(401, "This code is not valid any more"))
        await computer.hold(pairing)
        let model = unpairedModel(computer)
        defer { model.clearPairing() }

        let scanner = Task { await model.pairUsingPayload(self.qrCode) }
        try await eventually("the code is on its way") { await self.computer.count(self.pairing) == 1 }
        let field = Task { await model.pair() }
        try await Task.sleep(nanoseconds: 50_000_000)
        await computer.release(pairing)

        let answers = await [scanner.value, field.value]
        XCTAssertEqual(answers, [true, true])
        let sent = await computer.count(pairing)
        XCTAssertEqual(sent, 1)
        XCTAssertTrue(model.isPaired)
    }

    func testTheSameCodeForAnotherComputerIsSentThere() async throws {
        await computer.answer(pairing, paired)
        await computer.hold(pairing)
        let model = unpairedModel(computer)
        defer { model.clearPairing() }
        let first = Task { await model.pairUsingPayload(self.qrCode) }
        try await eventually("the code is on its way") { await self.computer.count(self.pairing) == 1 }
        model.backendURL = "http://127.0.0.2:4010"
        let second = Task { await model.pair() }
        try await eventually("the other computer is asked") { await self.computer.count(self.pairing) == 2 }
        await computer.release(pairing)
        let answers = await [first.value, second.value]
        XCTAssertEqual(answers, [false, true])
        XCTAssertEqual(model.pairedBackendURL, "http://127.0.0.2:4010")
    }

    private final class Code: ObservableObject {
        @Published var text = ""
        var sent = 0
    }

    private struct Field: View {
        @ObservedObject var code: Code

        var body: some View {
            PairingCodeEntryView(code: $code.text, onSubmit: { code.sent += 1 }, isLoading: false)
        }
    }

    func testOnlyTypingTheLastDigitSendsTheCode() async throws {
        let code = Code()
        let screen = try ScreenReader(Field(code: code))
        defer { screen.close() }
        try await screen.settle()
        // A scanned code fills the field too.
        code.text = "654321"
        try await screen.settle()
        XCTAssertEqual(code.sent, 0)

        code.text = ""
        let field = PairingCodeEntryView(code: Binding(get: { code.text }, set: { code.text = $0 }), onSubmit: { code.sent += 1 }, isLoading: false)
        for text in ["1", "12345", "123456", "123456"] { field.type(text) }
        XCTAssertEqual(code.sent, 1)
        XCTAssertEqual(code.text, "123456")
    }

    // MARK: - After an update

    func testAPhoneThatWasPairedBeforeTheUpdateIsToldToPairAgain() async throws {
        XCTAssertFalse(unpairedModel(computer).mustPairAgainAfterUpdate, "A new phone is told nothing about an update")

        UserDefaults.standard.set("token-of-an-older-version", forKey: "helperToken")
        let credentials = LifecyclePairingCredentialStore()
        let model = HelperViewModel(
            api: APIClient(transport: { try await self.computer.handle($0) }), sseClient: LifecycleSSEStream(), loadStoredPairingIdentity: credentials.load,
            storePairingIdentity: credentials.store, revokeStoredPairingIdentity: credentials.revoke, startLongLivedServices: false
        )
        defer { model.clearPairing() }
        XCTAssertFalse(model.isPaired)
        XCTAssertTrue(model.mustPairAgainAfterUpdate)
        let screen = try ScreenReader(TodayTab(model: model, onNavigate: { _ in }))
        defer { screen.close() }
        try await screen.settle()
        XCTAssertTrue(screen.texts().contains { $0.contains("needs a new pairing") }, "\(screen.texts())")

        XCTAssertTrue(model.replacePairingIdentity(baseURL: "http://127.0.0.1:4010", token: "fresh-token"))
        XCTAssertFalse(model.mustPairAgainAfterUpdate)
    }

    // MARK: - Camera

    /// Without this text iOS ends the app when it asks for the camera.
    func testTheAppSaysWhatTheCameraIsFor() {
        let text = Bundle.main.object(forInfoDictionaryKey: "NSCameraUsageDescription") as? String
        XCTAssertEqual(text, "SideLink scans the QR code on your computer to pair with it.")
    }

    func testTheCameraIsAskedForOnceAndANoIsNoDeadEnd() async {
        func ask(_ status: AVAuthorizationStatus, says: Bool = false, starts: Bool = true) async -> (CameraAccess.Answer, Int) {
            var asked = 0
            var access = CameraAccess()
            access.status = { status }
            access.request = { asked += 1; return says }
            access.isAvailable = { starts }
            return (await access.ask(), asked)
        }
        for (given, answer, asked) in [
            (await ask(.notDetermined, says: true), CameraAccess.Answer.ready, 1),
            (await ask(.notDetermined), .notAllowed, 1),
            (await ask(.denied), .notAllowed, 0),
            (await ask(.restricted), .notAllowed, 0),
            (await ask(.authorized), .ready, 0),
            (await ask(.authorized, starts: false), .unavailable, 0),
        ] {
            XCTAssertEqual(given.0, answer)
            XCTAssertEqual(given.1, asked)
        }
    }

    func testWithoutTheCameraTheSheetLeadsToTheCode() async throws {
        for answer in [CameraAccess.Answer.notAllowed, .unavailable] {
            let screen = try ScreenReader(PairingQRScannerSheet(onPayload: { _ in }, access: answer))
            defer { screen.close() }
            try await screen.settle()
            XCTAssertTrue(screen.texts().contains { $0.contains("Enter the 6-digit code instead") }, "\(answer): \(screen.texts())")
        }
    }

    // MARK: - Local network

    private final class Probe: LocalNetworkProbing {
        let answer: @Sendable (LocalNetworkProbe.Answer) -> Void
        var isCancelled = false

        init(_ answer: @escaping @Sendable (LocalNetworkProbe.Answer) -> Void) { self.answer = answer }
        func cancel() { isCancelled = true }
    }

    func testSilenceIsNoPermission() async throws {
        UserDefaults.standard.removeObject(forKey: PermissionCoordinator.localNetworkStateKey)
        defer { UserDefaults.standard.removeObject(forKey: PermissionCoordinator.localNetworkStateKey) }
        var probes: [Probe] = []
        func coordinator() -> PermissionCoordinator {
            PermissionCoordinator(localNetworkPatience: 0.05) { answer in
                probes.append(Probe(answer))
                return probes.last!
            }
        }
        let permissions = coordinator()
        permissions.requestLocalNetworkIfNeeded(force: true)
        XCTAssertEqual(permissions.localNetwork, .requesting)
        try await eventually("the wait ends") { permissions.localNetwork != .requesting }
        XCTAssertEqual(permissions.localNetwork, .unconfirmed)
        XCTAssertEqual(permissions.localNetwork.statusLabel, "Not confirmed")
        XCTAssertEqual(coordinator().localNetwork, .unconfirmed, "Nor after a restart")
        XCTAssertFalse(probes[0].isCancelled, "The person may still be reading the question")

        // Who reads the question for a long time still gets to say no, and then yes.
        probes[0].answer(.denied)
        try await eventually("the no arrives") { permissions.localNetwork == .denied }
        probes[0].answer(.found)
        try await eventually("the yes arrives") { permissions.localNetwork == .granted }
        XCTAssertEqual(coordinator().localNetwork, .granted)
    }

    func testAnEarlierProbeDoesNotAnswerForALaterOne() async throws {
        defer { UserDefaults.standard.removeObject(forKey: PermissionCoordinator.localNetworkStateKey) }
        var probes: [Probe] = []
        let permissions = PermissionCoordinator(localNetworkPatience: 60) { answer in
            probes.append(Probe(answer))
            return probes.last!
        }
        permissions.requestLocalNetworkIfNeeded(force: true)
        permissions.requestLocalNetworkIfNeeded(force: true)
        XCTAssertTrue(probes[0].isCancelled)
        probes[0].answer(.found)
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(permissions.localNetwork, .requesting)
        probes[1].answer(.denied)
        try await eventually("the answer arrives") { permissions.localNetwork == .denied }
    }

    // MARK: - Settings

    func testOnlyAPairedPhoneCanDisconnect() async throws {
        for (model, canDisconnect) in [(unpairedModel(computer), false), (pairedModel(computer), true)] {
            defer { model.clearPairing() }
            let screen = try ScreenReader(SettingsTab(model: model, permissions: .shared))
            defer { screen.close() }
            try await screen.settle()
            XCTAssertEqual(screen.texts().contains("Disconnect"), canDisconnect, "\(screen.texts())")
        }
    }
}
