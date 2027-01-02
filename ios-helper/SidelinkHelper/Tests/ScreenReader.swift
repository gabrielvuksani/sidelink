import SwiftUI
import UIKit
import XCTest
@testable import SidelinkHelper

/// Reads what a page says, the way a screen reader does: from the real page in a real window.
@MainActor
final class ScreenReader {
    static let size = CGSize(width: 390, height: 3_000)
    private let window: UIWindow

    init(_ page: some View) throws {
        try Self.turnOn()
        // Without a scene the window never shows, and the page would load nothing.
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window = UIWindow(windowScene: scene)
        // Tall, because what is below the edge is not drawn.
        window.frame = CGRect(origin: .zero, size: Self.size)
        window.rootViewController = UIHostingController(rootView: page)
        window.makeKeyAndVisible()
    }

    func close() {
        window.isHidden = true
        window.rootViewController = nil
    }

    func settle(_ seconds: Double = 0.6) async throws {
        window.layoutIfNeeded()
        try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
        window.layoutIfNeeded()
    }

    /// Every text, as often as it is there.
    func texts(withButtons: Bool = true) -> [String] {
        let onThePage = Self.elements(in: window).filter { withButtons || !$0.accessibilityTraits.contains(.button) }
        return (onThePage.flatMap { [$0.accessibilityLabel, $0.accessibilityValue] } + question).compactMap { $0 }.filter { !$0.isEmpty }
    }

    /// iOS draws a question only while the app is in front, which a test is not always. So this asks the question itself.
    private var question: [String?] {
        guard let alert = window.rootViewController?.presentedViewController as? UIAlertController else { return [] }
        return [alert.title, alert.message] + alert.actions.map(\.title)
    }

    /// Without the buttons, once nothing changes any more.
    func claims() async throws -> [String] {
        var before: [String] = []
        for _ in 0 ..< 15 {
            try await settle(0.4)
            let now = texts(withButtons: false)
            if now == before, !now.isEmpty { break }
            before = now
        }
        return before
    }

    /// Where each text stands, in points.
    func places() -> [(text: String, frame: CGRect)] {
        Self.elements(in: window).compactMap { element in element.accessibilityLabel.map { ($0, element.accessibilityFrame) } }
    }

    func isEnabled(_ label: String) -> Bool {
        Self.elements(in: window).contains { $0.accessibilityLabel == label && !$0.accessibilityTraits.contains(.notEnabled) }
    }

    /// The buttons with this label that can be pressed.
    func enabled(_ label: String) -> Int {
        Self.elements(in: window).filter { $0.accessibilityLabel == label && $0.accessibilityTraits.contains(.button) && !$0.accessibilityTraits.contains(.notEnabled) }.count
    }

    func canPress(_ label: String) -> Bool { enabled(label) > 0 }

    /// Everything that is there, and whether it can be used.
    func everything() -> [String] {
        Self.elements(in: window).map { "\($0.accessibilityLabel ?? ""), \($0.accessibilityValue ?? "")\($0.accessibilityTraits.contains(.notEnabled) ? ", off" : "")" }
    }

    /// The first picture, before any time has passed.
    func layOut() { window.layoutIfNeeded() }

    func press(_ label: String) throws {
        let all = Self.elements(in: window)
        let button = all.first { $0.accessibilityLabel == label && $0.accessibilityTraits.contains(.button) }
        XCTAssertTrue(try XCTUnwrap(button, "No button \(label) in \(all.compactMap(\.accessibilityLabel))").accessibilityActivate(), label)
    }

    /// For a whole row, which says more than its title.
    func press(rowWith words: String) throws {
        let rows = Self.elements(in: window).filter { $0.accessibilityTraits.contains(.button) }.compactMap(\.accessibilityLabel)
        try press(try XCTUnwrap(rows.first { $0.contains(words) }, "No row with \(words) in \(rows)"))
    }

    private static func elements(in window: UIWindow) -> [NSObject] {
        var found: [NSObject] = []
        var seen: Set<ObjectIdentifier> = []
        func visit(_ object: NSObject) {
            guard seen.insert(ObjectIdentifier(object)).inserted else { return }
            if let view = object as? UIView, view.isHidden || view.accessibilityElementsHidden { return }
            if object.isAccessibilityElement { found.append(object) }
            let count = object.accessibilityElementCount()
            if let inside = object.accessibilityElements as? [NSObject] {
                inside.forEach(visit)
            } else if count != NSNotFound, count > 0 {
                (0 ..< count).compactMap { object.accessibilityElement(at: $0) as? NSObject }.forEach(visit)
            }
            (object as? UIView)?.subviews.forEach(visit)
        }
        visit(window)
        if let presented = window.rootViewController?.presentedViewController?.view { visit(presented) }
        return found
    }

    /// SwiftUI describes its views only while something on the device asks for it, such as VoiceOver or a UI test.
    private static func turnOn() throws {
        let root = ProcessInfo.processInfo.environment["IPHONE_SIMULATOR_ROOT"] ?? ""
        let library = try XCTUnwrap(dlopen(root + "/usr/lib/libAccessibility.dylib", RTLD_NOW) ?? dlopen("/usr/lib/libAccessibility.dylib", RTLD_NOW))
        let setter = try XCTUnwrap(dlsym(library, "_AXSSetAutomationEnabled"))
        unsafeBitCast(setter, to: (@convention(c) (Int32) -> Void).self)(1)
    }
}
