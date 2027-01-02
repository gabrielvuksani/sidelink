import XCTest
import UIKit
import SwiftUI
@testable import SidelinkHelper

final class DesignSystemAccessibilityTests: XCTestCase {
    func testOnlyHttpsPicturesOfASourceAreLoaded() {
        XCTAssertEqual(SourceImageURL.checked("https://example.com/a.png")?.absoluteString, "https://example.com/a.png")
        XCTAssertNotNil(SourceImageURL.checked("HTTPS://example.com/a.png"))
        for refused in ["http://example.com/a.png", "http://192.168.1.1/admin?reboot=1", "data:image/png;base64,AAAA", "file:///etc/hosts", "javascript:alert(1)", "https://", "https:a.png", "//example.com/a.png", "a.png", "", nil] {
            XCTAssertNil(SourceImageURL.checked(refused), refused ?? "nothing")
        }
    }

    func testTheWebsiteOfASourceIsAWebsite() {
        for opened in ["https://example.com", "http://example.com/a?b=c", "HTTPS://example.com"] {
            XCTAssertNotNil(SourceWebsiteURL.checked(opened), opened)
        }
        for refused in ["tel:112", "sms:112", "facetime:a@example.com", "sidelink://source?url=https://example.com", "itms-services://?action=download-manifest&url=https://example.com/a.plist", "javascript:alert(1)", "file:///etc/hosts", "prefs:root=General", "https:", "example.com", "", nil] {
            XCTAssertNil(SourceWebsiteURL.checked(refused), refused ?? "nothing")
        }
    }

    func testAccentFilledControlsMeetTextContrastAcrossAppearances() throws {
        let appearances: [(UIUserInterfaceStyle, UIAccessibilityContrast)] = [
            (.light, .normal),
            (.light, .high),
            (.dark, .normal),
            (.dark, .high),
        ]

        for (style, contrast) in appearances {
            let traits = UITraitCollection { mutableTraits in
                mutableTraits.userInterfaceStyle = style
                mutableTraits.accessibilityContrast = contrast
            }
            let accent = UIColor(Color.slAccent).resolvedColor(with: traits)
            let foreground = UIColor(Color.slOnAccent).resolvedColor(with: traits)

            XCTAssertGreaterThanOrEqual(
                try contrastRatio(accent, foreground),
                4.5,
                "Accent controls must remain readable in \(style) appearance with \(contrast) contrast"
            )
        }
    }

    /// Lines under the headings of Today and Activity, footers, small dates, and the word beside each step.
    func testMutedWordsCanBeReadOnEveryBackground() throws {
        for style in [UIUserInterfaceStyle.light, .dark] {
            for contrast in [UIAccessibilityContrast.normal, .high] {
                let traits = UITraitCollection { mutableTraits in
                    mutableTraits.userInterfaceStyle = style
                    mutableTraits.accessibilityContrast = contrast
                }
                let steps = ["completed", "running", "failed", "pending", "skipped"]
                for (name, color) in [("muted", Color.slMuted)] + steps.map({ ($0, installStepWordColor($0)) }) {
                    let words = UIColor(color).resolvedColor(with: traits)
                    XCTAssertEqual(words.cgColor.alpha, 1, "What is behind them must not change them")
                    for background in [UIColor.systemGroupedBackground, .secondarySystemGroupedBackground, .systemBackground] {
                        XCTAssertGreaterThanOrEqual(try contrastRatio(words, background.resolvedColor(with: traits)), 4.5, "\(name) \(style) \(contrast) \(background)")
                    }
                }
            }
        }
    }

    /// Red, orange and green words: on a card, on the background of a list, in a sheet, on the cards of Settings with the
    /// shine behind them, and on a tint of their own colour, which is at most 0.14 strong in light and 0.16 in dark. And the
    /// words on a button that is filled with one of them.
    func testColouredWordsCanBeReadOnEveryGround() throws {
        let colours = [("accent", Color.slAccent), ("success", .slSuccess), ("warning", .slWarning), ("danger", .slDanger)]
        for style in [UIUserInterfaceStyle.light, .dark] { for contrast in [UIAccessibilityContrast.normal, .high] { for level in [UIUserInterfaceLevel.base, .elevated] {
            let traits = UITraitCollection { mutableTraits in
                mutableTraits.userInterfaceStyle = style
                mutableTraits.accessibilityContrast = contrast
                mutableTraits.userInterfaceLevel = level
            }
            let measured = style == .dark ? UIColor(red: 0.20, green: 0.20, blue: 0.22, alpha: 1) : UIColor(red: 0.94, green: 0.957, blue: 0.96, alpha: 1)
            for (name, color) in colours {
                let words = UIColor(color).resolvedColor(with: traits)
                for ground in [UIColor.systemGroupedBackground, .secondarySystemGroupedBackground, .systemBackground, measured].map({ $0.resolvedColor(with: traits) }) {
                    for (behind, what) in [(ground, "plain"), (try mixed(words, style == .dark ? 0.16 : 0.14, over: ground), "on its own tint")] {
                        XCTAssertGreaterThanOrEqual(try contrastRatio(words, behind), 4.5, "\(name), \(what), \(style.rawValue) \(contrast.rawValue) \(ground)")
                    }
                }
                XCTAssertGreaterThanOrEqual(try contrastRatio(UIColor(Color.slOnAccent).resolvedColor(with: traits), words), 4.5, "on a button: \(name)")
            }
        } } }
    }

    private func mixed(_ color: UIColor, _ strength: CGFloat, over ground: UIColor) throws -> UIColor {
        func parts(_ color: UIColor) throws -> [CGFloat] {
            var (red, green, blue, alpha): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
            guard color.getRed(&red, green: &green, blue: &blue, alpha: &alpha) else { throw XCTSkip("Unable to resolve the colour") }
            return [red, green, blue]
        }
        let (over, under) = (try parts(color), try parts(ground))
        let result = zip(over, under).map { $0 * strength + $1 * (1 - strength) }
        return UIColor(red: result[0], green: result[1], blue: result[2], alpha: 1)
    }

    /// Off has to look off, in the colours and not only when somebody presses.
    @MainActor
    func testAButtonThatIsOffLooksOff() throws {
        func words(_ button: some View, _ scheme: ColorScheme) throws -> Double {
            let ground = scheme == .dark ? Color.black : .white
            let image = try XCTUnwrap(ImageRenderer(content: button.padding(8).background(ground).environment(\.colorScheme, scheme)).cgImage)
            var data = [UInt8](repeating: 0, count: image.width * image.height * 4)
            let context = try XCTUnwrap(CGContext(data: &data, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
            // How far everything in it stands out from the ground.
            let base = scheme == .dark ? 0.0 : 255.0
            return data.enumerated().filter { $0.offset % 4 != 3 }.map { abs(Double($0.element) - base) }.max() ?? 0
        }
        for scheme in [ColorScheme.light, .dark] {
            let small = Button("Remove") {}.buttonStyle(.sidelinkQuickAction(tint: .slDanger)), filled = Button("Add Source") {}.buttonStyle(.sidelink)
            for (name, on, off) in [
                ("small", try words(small, scheme), try words(small.disabled(true), scheme)),
                ("filled", try words(filled, scheme), try words(filled.disabled(true), scheme)),
            ] {
                XCTAssertGreaterThan(on, 150, "\(name) \(scheme)")
                XCTAssertLessThan(off, on * 0.6, "\(name) \(scheme)")
            }
        }
    }

    private func contrastRatio(_ lhs: UIColor, _ rhs: UIColor) throws -> CGFloat {
        let left = try relativeLuminance(lhs)
        let right = try relativeLuminance(rhs)
        return (max(left, right) + 0.05) / (min(left, right) + 0.05)
    }

    private func relativeLuminance(_ color: UIColor) throws -> CGFloat {
        var red: CGFloat = 0
        var green: CGFloat = 0
        var blue: CGFloat = 0
        var alpha: CGFloat = 0
        guard color.getRed(&red, green: &green, blue: &blue, alpha: &alpha) else {
            throw XCTSkip("Unable to resolve design-system color components")
        }

        func linearize(_ component: CGFloat) -> CGFloat {
            component <= 0.04045
                ? component / 12.92
                : pow((component + 0.055) / 1.055, 2.4)
        }

        return 0.2126 * linearize(red)
            + 0.7152 * linearize(green)
            + 0.0722 * linearize(blue)
    }
}
