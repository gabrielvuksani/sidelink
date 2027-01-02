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
