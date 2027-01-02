import SwiftUI
import XCTest
@testable import SidelinkHelper

@MainActor
final class LogTimeTests: XCTestCase {
    private let moment = "2026-07-20T12:34:54.061Z"

    func testTheTimeIsTheOneOnTheClockOfTheReader() throws {
        for (place, hours) in [("America/New_York", ["8:34:54", "08:34:54"]), ("Asia/Kolkata", ["6:04:54", "18:04:54"]), ("UTC", ["12:34:54"])] {
            let zone = try XCTUnwrap(TimeZone(identifier: place))
            for text in [moment, "2026-07-20T12:34:54Z"] {
                let time = SidelinkDateFormatting.timeOfDay(text, timeZone: zone)
                XCTAssertTrue(hours.contains { time.hasPrefix($0) }, "\(place): \(time)")
            }
        }
        XCTAssertEqual(SidelinkDateFormatting.timeOfDay("no time"), "no time")
    }

    func testTheLogShowsTheWholeTime() async throws {
        let line = try decoded(InstallJobLogDTO.self, #"{"id":"x","jobId":"job","level":"info","message":"Signing the app","at":"\#(moment)"}"#)
        let screen = try ScreenReader(InstallVerboseLogConsole(logs: [line], state: .loaded, maxHeight: 200))
        defer { screen.close() }
        try await screen.settle()
        let time = SidelinkDateFormatting.timeOfDay(moment)
        XCTAssertTrue(screen.texts().contains("[\(time)] Signing the app"), "\(screen.texts())")
    }
}
