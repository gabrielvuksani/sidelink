import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Color Palette
extension Color {
    static let slAccent = Color(uiColor: UIColor { traits in
        if traits.userInterfaceStyle == .dark {
            return traits.accessibilityContrast == .high
                ? UIColor(red: 0.42, green: 0.94, blue: 0.88, alpha: 1)
                : UIColor(red: 0.30, green: 0.82, blue: 0.77, alpha: 1)
        }
        return traits.accessibilityContrast == .high
            ? UIColor(red: 0.00, green: 0.33, blue: 0.32, alpha: 1)
            : UIColor(red: 0.00, green: 0.43, blue: 0.41, alpha: 1)
    })
    static let slOnAccent = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark ? .black : .white
    })
    // Compatibility alias for screens that have not yet migrated to the
    // single-accent system.
    static let slAccent2 = slAccent
    // Small words stand in these too, on cards, on the background of a list, in a sheet, and on a light tint of the same
    // colour. There they need 4.5 to 1, so each has a value for light and one for dark.
    static let slSuccess = adaptive(light: (0.06, 0.43, 0.24), dark: (0.12, 0.82, 0.47), lightHigh: (0.00, 0.32, 0.14), darkHigh: (0.42, 0.95, 0.64))
    static let slWarning = adaptive(light: (0.62, 0.27, 0.00), dark: (1.00, 0.63, 0.37), lightHigh: (0.46, 0.19, 0.00), darkHigh: (1.00, 0.79, 0.64))
    static let slDanger = adaptive(light: (0.71, 0.10, 0.14), dark: (1.00, 0.61, 0.64), lightHigh: (0.55, 0.00, 0.04), darkHigh: (1.00, 0.77, 0.79))
    /// For small words outside a card. The system's grey is 3.6 to 1 on the background of a list, and `.secondary`
    /// in a heading is weaker still, because it counts from the grey of the heading. Small words need 4.5 to 1.
    static let slMuted = Color(uiColor: UIColor { traits in
        let isHighContrast = traits.accessibilityContrast == .high
        if traits.userInterfaceStyle == .dark {
            return UIColor(white: isHighContrast ? 0.85 : 0.68, alpha: 1)
        }
        return UIColor(white: isHighContrast ? 0.25 : 0.38, alpha: 1)
    })

    private typealias Parts = (red: CGFloat, green: CGFloat, blue: CGFloat)

    private static func adaptive(light: Parts, dark: Parts, lightHigh: Parts, darkHigh: Parts) -> Color {
        Color(uiColor: UIColor { traits in
            let isHigh = traits.accessibilityContrast == .high
            let parts = traits.userInterfaceStyle == .dark ? (isHigh ? darkHigh : dark) : (isHigh ? lightHigh : light)
            return UIColor(red: parts.red, green: parts.green, blue: parts.blue, alpha: 1)
        })
    }

    /// Initialize a Color from a hex string like "#6366f1" or "6366f1"
    init?(hex: String?) {
        guard let hex = hex else { return nil }
        let cleaned = hex.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "#", with: "")
        guard cleaned.count == 6, let rgb = UInt64(cleaned, radix: 16) else { return nil }
        self.init(
            red: Double((rgb >> 16) & 0xFF) / 255,
            green: Double((rgb >> 8) & 0xFF) / 255,
            blue: Double(rgb & 0xFF) / 255
        )
    }
}

struct SidelinkBrandIcon: View {
    var size: CGFloat = 56

    var body: some View {
        Image("BrandMark")
            .resizable()
            .renderingMode(.original)
            .interpolation(.high)
            .scaledToFill()
            .frame(width: size, height: size)
            .clipShape(RoundedRectangle(cornerRadius: size * 0.22, style: .continuous))
            .shadow(color: .black.opacity(0.12), radius: size * 0.1, y: size * 0.04)
    }
}

struct SidelinkBackdrop: View {
    var accent: Color = .slAccent
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        LinearGradient(
            colors: colorScheme == .dark
                ? [Color(red: 0.01, green: 0.01, blue: 0.015), Color(red: 0.03, green: 0.035, blue: 0.05), Color(red: 0.01, green: 0.01, blue: 0.015)]
                : [Color(red: 0.965, green: 0.978, blue: 0.995), Color.white, Color(red: 0.972, green: 0.982, blue: 0.988)],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
        )
        .overlay(alignment: .topTrailing) {
            Circle()
                .fill(accent.opacity(colorScheme == .dark ? 0.18 : 0.12))
                .frame(width: colorScheme == .dark ? 320 : 260, height: colorScheme == .dark ? 320 : 260)
                .blur(radius: colorScheme == .dark ? 42 : 24)
                .offset(x: 88, y: -56)
        }
        .overlay(alignment: .bottomLeading) {
            RoundedRectangle(cornerRadius: 120, style: .continuous)
                .fill(Color.slAccent2.opacity(colorScheme == .dark ? 0.15 : 0.10))
                .frame(width: 220, height: 220)
                .rotationEffect(.degrees(24))
                .blur(radius: colorScheme == .dark ? 20 : 12)
                .offset(x: -92, y: 84)
        }
        .overlay {
            if colorScheme == .dark {
                Rectangle()
                    .fill(
                        LinearGradient(
                            colors: [Color.black.opacity(0.0), Color.black.opacity(0.12), Color.black.opacity(0.28)],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
            }
        }
    }
}

struct LiquidPanelModifier: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        content
            .padding(20)
            .background {
                RoundedRectangle(cornerRadius: 28, style: .continuous)
                    .fill(colorScheme == .dark ? Color.white.opacity(0.07) : Color.white.opacity(0.68))
                    .overlay {
                        RoundedRectangle(cornerRadius: 28, style: .continuous)
                            .stroke(colorScheme == .dark ? Color.white.opacity(0.10) : Color.white.opacity(0.55), lineWidth: 1)
                    }
                    .overlay(alignment: .topLeading) {
                        RoundedRectangle(cornerRadius: 28, style: .continuous)
                            .fill(
                                LinearGradient(
                                    colors: [Color.white.opacity(colorScheme == .dark ? 0.06 : 0.28), .clear],
                                    startPoint: .topLeading,
                                    endPoint: .bottomTrailing
                                )
                            )
                    }
                    .shadow(color: .black.opacity(colorScheme == .dark ? 0.42 : 0.08), radius: colorScheme == .dark ? 28 : 18, y: colorScheme == .dark ? 14 : 8)
            }
    }
}

extension View {
    func liquidPanel() -> some View {
        modifier(LiquidPanelModifier())
    }
}

struct SidelinkSectionIntro: View {
    let eyebrow: String?
    let title: String
    let subtitle: String

    init(eyebrow: String? = nil, title: String, subtitle: String) {
        self.eyebrow = eyebrow
        self.title = title
        self.subtitle = subtitle
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let eyebrow, !eyebrow.isEmpty {
                Text(eyebrow.uppercased())
                    .font(.caption2.weight(.semibold))
                    .tracking(1.1)
                    .foregroundStyle(.secondary)
            }
            Text(title)
                .font(.system(size: 28, weight: .bold, design: .rounded))
                .foregroundStyle(.primary)
            Text(subtitle)
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct SidelinkMetricTile: View {
    let label: String
    let value: String
    var tint: Color = .slAccent
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            // Single-line text scales down instead of breaking inside a word.
            Text(label.uppercased())
                .font(.caption2.weight(.semibold))
                .tracking(1.0)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
            Text(value)
                .font(.system(size: 22, weight: .bold, design: .rounded))
                .foregroundStyle(.primary)
                .lineLimit(1)
                .minimumScaleFactor(0.6)
                .accessibilityLabel(value == LoadState.unknownNumber ? "Not known" : value)
            Capsule()
                .fill(tint.opacity(0.22))
                .frame(width: 34, height: 5)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .padding(16)
        .background((colorScheme == .dark ? Color.white.opacity(0.06) : Color.white.opacity(0.72)), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    }
}

/// Side by side, or under each other when the text is too large for that.
struct SidelinkRow<Content: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    var alignment: VerticalAlignment = .center
    var spacing: CGFloat = 12
    @ViewBuilder let content: Content

    var body: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: spacing))
            : AnyLayout(HStackLayout(alignment: alignment, spacing: spacing))
        layout { content }
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The place of the icon in front of a row's text. It grows with the text, or a large icon
/// would reach the edge of the card.
struct SidelinkIconColumn: ViewModifier {
    @ScaledMetric(relativeTo: .body) private var side: CGFloat = 24

    func body(content: Content) -> some View {
        content.frame(minWidth: side, minHeight: side, alignment: .top)
    }
}

extension View {
    func sidelinkIconColumn() -> some View { modifier(SidelinkIconColumn()) }
}

/// Icon and text beside each other at every size. In a list the system lets the second line
/// run back under the icon at the largest text sizes.
struct SidelinkMessageLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            configuration.icon
            configuration.title.frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

extension LabelStyle where Self == SidelinkMessageLabelStyle {
    static var sidelinkMessage: SidelinkMessageLabelStyle { SidelinkMessageLabelStyle() }
}

/// A row of tiles that are all as high as the highest one.
struct SidelinkTileRow<Tiles: View>: View {
    @ViewBuilder let tiles: Tiles

    var body: some View {
        SidelinkRow { tiles }
            .fixedSize(horizontal: false, vertical: true)
    }
}

struct SidelinkStatusTile: View {
    let label: String
    let value: String
    var detail: String? = nil
    var tint: Color = .slAccent
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(label.uppercased())
                .font(.caption2.weight(.semibold))
                .tracking(1.0)
                .foregroundStyle(.secondary)
            Text(value)
                .font(.subheadline.weight(.bold))
                .foregroundStyle(tint)
                .accessibilityLabel(value == LoadState.unknownNumber ? "Not known" : value)
            if let detail, !detail.isEmpty {
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .fill(colorScheme == .dark ? Color.white.opacity(0.06) : Color.white.opacity(0.78))
                .overlay(
                    RoundedRectangle(cornerRadius: 20, style: .continuous)
                        .stroke(tint.opacity(0.14), lineWidth: 1)
                )
        )
    }
}

struct SidelinkFeatureCard: View {
    let icon: String
    let title: String
    let message: String
    var tint: Color = .slAccent
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            ZStack {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(tint.opacity(colorScheme == .dark ? 0.20 : 0.12))
                    .frame(width: 42, height: 42)
                Image(systemName: icon)
                    .font(.headline)
                    .foregroundStyle(tint)
            }

            VStack(alignment: .leading, spacing: 5) {
                Text(title)
                    .font(.headline)
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }

            Spacer(minLength: 0)
        }
        .padding(18)
        .background((colorScheme == .dark ? Color.white.opacity(0.07) : Color.white.opacity(0.95)), in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    }
}

struct SidelinkQuickActionButtonStyle: ButtonStyle {
    var tint: Color = .slAccent
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.primary)
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .fill(Color(uiColor: UIColor { trait in
                        if trait.userInterfaceStyle == .dark {
                            return UIColor.white.withAlphaComponent(configuration.isPressed ? 0.10 : 0.14)
                        }
                        return UIColor.white.withAlphaComponent(configuration.isPressed ? 0.62 : 0.82)
                    }))
                    .overlay {
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .stroke(tint.opacity(0.16), lineWidth: 1)
                    }
            )
            .opacity(isEnabled ? 1 : 0.4)
            .scaleEffect(configuration.isPressed ? 0.985 : 1)
            .animation(.easeOut(duration: 0.16), value: configuration.isPressed)
    }
}

extension ButtonStyle where Self == SidelinkQuickActionButtonStyle {
    static var sidelinkQuickAction: SidelinkQuickActionButtonStyle { SidelinkQuickActionButtonStyle() }
    static func sidelinkQuickAction(tint: Color) -> SidelinkQuickActionButtonStyle { SidelinkQuickActionButtonStyle(tint: tint) }
}

struct SidelinkInsetPanelModifier: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        content
            .padding(16)
            .background(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .fill(colorScheme == .dark ? Color.white.opacity(0.06) : Color.white.opacity(0.72))
            )
    }
}

struct SidelinkFieldModifier: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        content
            .padding(.horizontal, 14)
            .padding(.vertical, 13)
            .background(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .fill(colorScheme == .dark ? Color.white.opacity(0.07) : Color.white.opacity(0.78))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(colorScheme == .dark ? Color.white.opacity(0.08) : Color.black.opacity(0.06), lineWidth: 1)
            )
    }
}

// MARK: - Card Style Modifier
struct SidelinkCardStyle: ViewModifier {
    @Environment(\.colorScheme) var colorScheme

    func body(content: Content) -> some View {
        content
            .padding()
            .background {
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .fill(
                        LinearGradient(
                            colors: colorScheme == .dark
                                ? [Color.white.opacity(0.08), Color.white.opacity(0.04)]
                                : [Color.white.opacity(0.95), Color(red: 0.96, green: 0.97, blue: 0.99)],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        )
                    )
                    .overlay {
                        RoundedRectangle(cornerRadius: 22, style: .continuous)
                            .stroke(
                                colorScheme == .dark
                                    ? Color.white.opacity(0.10)
                                    : Color.black.opacity(0.06),
                                lineWidth: 0.5
                            )
                    }
                    .shadow(color: .black.opacity(colorScheme == .dark ? 0.35 : 0.06), radius: 12, y: 4)
                    .shadow(color: .black.opacity(colorScheme == .dark ? 0.15 : 0.03), radius: 2, y: 1)
            }
    }
}

extension View {
    func sidelinkCard() -> some View {
        modifier(SidelinkCardStyle())
    }

    func sidelinkInsetPanel() -> some View {
        modifier(SidelinkInsetPanelModifier())
    }

    func sidelinkField() -> some View {
        modifier(SidelinkFieldModifier())
    }
}

// MARK: - Hero Card Modifier (20pt corners, gradient overlay)
struct HeroCardModifier: ViewModifier {
    var tintColor: Color

    func body(content: Content) -> some View {
        content
            .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
            .overlay(alignment: .bottom) {
                LinearGradient(
                    colors: [.clear, tintColor.opacity(0.55)],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .frame(height: 100)
                .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
                .allowsHitTesting(false)
            }
    }
}

extension View {
    func heroCard(tint: Color = .slAccent) -> some View {
        modifier(HeroCardModifier(tintColor: tint))
    }
}

// MARK: - App Icon Style Modifier
struct AppIconStyle: ViewModifier {
    var size: CGFloat = 60

    func body(content: Content) -> some View {
        content
            .frame(width: size, height: size)
            .clipShape(RoundedRectangle(cornerRadius: size * 0.22, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: size * 0.22, style: .continuous)
                    .stroke(.secondary.opacity(0.15), lineWidth: 0.5)
            }
    }
}

extension View {
    func appIconStyle(size: CGFloat = 60) -> some View {
        modifier(AppIconStyle(size: size))
    }
}

// MARK: - Section Header Style
struct SectionHeaderStyle: ViewModifier {
    func body(content: Content) -> some View {
        content
            .font(.system(size: 22, weight: .bold))
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

extension View {
    func sectionHeader() -> some View {
        modifier(SectionHeaderStyle())
    }
}

// MARK: - Address
/// An address on more than one line breaks after "@" and ".", so iOS puts no hyphen into it.
struct AddressText: View {
    let address: String

    init(_ address: String) { self.address = address }

    var body: some View {
        Text(address.replacingOccurrences(of: "([@.])", with: "$1\u{200B}", options: .regularExpression))
            .accessibilityLabel(address)
    }
}

/// A name and its value. The value wraps, because two addresses or devices can begin alike.
struct SidelinkValueRow: View {
    let title: String
    let systemImage: String
    let value: String
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        SidelinkRow(spacing: 8) {
            Label(title, systemImage: systemImage)
            Spacer()
            AddressText(value)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(dynamicTypeSize.isAccessibilitySize ? .leading : .trailing)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

// MARK: - Pill Badge
extension Shape where Self == RoundedRectangle {
    /// A pill on one line. On more lines the corners stay small, where a capsule would cut into the words.
    static var badge: RoundedRectangle { RoundedRectangle(cornerRadius: 16, style: .continuous) }
}

struct PillBadge: View {
    let text: String
    var color: Color = .slAccent
    var small: Bool = false

    var body: some View {
        Text(text)
            .font(small ? .caption2.bold() : .caption.bold())
            .foregroundStyle(color)
            .padding(.horizontal, small ? 6 : 10)
            .padding(.vertical, small ? 2 : 4)
            .background(color.opacity(0.14), in: .badge)
    }
}

// MARK: - Glassmorphism Card
struct GlassmorphismCard: ViewModifier {
    @Environment(\.colorScheme) var colorScheme

    func body(content: Content) -> some View {
        content
            .padding()
            .background {
                RoundedRectangle(cornerRadius: 24, style: .continuous)
                    .fill(
                        LinearGradient(
                            colors: colorScheme == .dark
                                ? [Color.white.opacity(0.09), Color.white.opacity(0.04)]
                                : [Color.white.opacity(0.82), Color.white.opacity(0.65)],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        )
                    )
                    .overlay {
                        RoundedRectangle(cornerRadius: 24, style: .continuous)
                            .stroke(
                                LinearGradient(
                                    colors: colorScheme == .dark
                                        ? [Color.white.opacity(0.14), Color.white.opacity(0.05)]
                                        : [Color.white.opacity(0.65), Color.white.opacity(0.25)],
                                    startPoint: .topLeading,
                                    endPoint: .bottomTrailing
                                ),
                                lineWidth: 0.5
                            )
                    }
                    .shadow(color: .black.opacity(colorScheme == .dark ? 0.40 : 0.08), radius: 16, y: 6)
                    .shadow(color: .black.opacity(colorScheme == .dark ? 0.15 : 0.03), radius: 2, y: 1)
            }
    }
}

extension View {
    func glassmorphismCard() -> some View {
        modifier(GlassmorphismCard())
    }
}

// MARK: - Animated Gradient Shimmer
struct GradientShimmer: ViewModifier {
    @State private var phase: CGFloat = 0
    var baseColor: Color

    func body(content: Content) -> some View {
        content
            .overlay {
                LinearGradient(
                    colors: [.clear, baseColor.opacity(0.25), .clear],
                    startPoint: .leading,
                    endPoint: .trailing
                )
                .offset(x: phase)
                .mask(content)
            }
            .onAppear {
                withAnimation(.linear(duration: 1.5).repeatForever(autoreverses: false)) {
                    phase = 300
                }
            }
    }
}

extension View {
    func gradientShimmer(color: Color = .white) -> some View {
        modifier(GradientShimmer(baseColor: color))
    }
}

// MARK: - Skeleton Loading Modifier
struct SkeletonModifier: ViewModifier {
    @State private var opacity: Double = 0.3

    func body(content: Content) -> some View {
        content
            .redacted(reason: .placeholder)
            .opacity(opacity)
            .animation(
                .easeInOut(duration: 0.8).repeatForever(autoreverses: true),
                value: opacity
            )
            .onAppear { opacity = 0.7 }
    }
}

extension View {
    func skeletonLoading() -> some View {
        modifier(SkeletonModifier())
    }
}

// MARK: - Skeleton Row (placeholder shape)
struct SkeletonRow: View {
    var lineCount: Int = 2

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(0..<lineCount, id: \.self) { i in
                RoundedRectangle(cornerRadius: 4)
                    .fill(.secondary.opacity(0.15))
                    .frame(height: i == 0 ? 16 : 12)
                    .frame(maxWidth: i == 0 ? .infinity : 180)
            }
        }
        .skeletonLoading()
        .padding(.vertical, 4)
    }
}

// MARK: - Slot Gauge Ring (circular progress)
struct SlotGaugeRing: View {
    let used: Int
    let total: Int
    var lineWidth: CGFloat = 8
    var size: CGFloat = 64

    private var fraction: Double {
        guard total > 0 else { return 0 }
        return min(Double(used) / Double(total), 1.0)
    }

    private var ringColor: Color {
        if fraction >= 1.0 { return .slDanger }
        if fraction >= 0.7 { return .slWarning }
        return .slAccent
    }

    var body: some View {
        ZStack {
            Circle()
                .stroke(.secondary.opacity(0.15), lineWidth: lineWidth)
            Circle()
                .trim(from: 0, to: fraction)
                .stroke(ringColor, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                .rotationEffect(.degrees(-90))
            VStack(spacing: 0) {
                Text("\(used)")
                    .font(.system(size: size * 0.25, weight: .bold, design: .rounded))
                Text("/ \(total)")
                    .font(.system(size: size * 0.14, design: .rounded))
                    .foregroundStyle(.secondary)
            }
        }
        .frame(width: size, height: size)
    }
}

// MARK: - Progress Bar (linear gauge)
struct LinearGaugeBar: View {
    let fraction: Double
    var height: CGFloat = 8

    private var barColor: Color {
        if fraction >= 1.0 { return .slDanger }
        if fraction >= 0.7 { return .slWarning }
        return .slSuccess
    }

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                RoundedRectangle(cornerRadius: height / 2)
                    .fill(.secondary.opacity(0.15))
                RoundedRectangle(cornerRadius: height / 2)
                    .fill(barColor)
                    .frame(width: geo.size.width * min(max(fraction, 0), 1))
            }
        }
        .frame(height: height)
    }
}

// MARK: - Haptic Helpers
struct Haptics {
    static func impact(_ style: UIImpactFeedbackGenerator.FeedbackStyle = .medium) {
        UIImpactFeedbackGenerator(style: style).impactOccurred()
    }
    static func notification(_ type: UINotificationFeedbackGenerator.FeedbackType) {
        UINotificationFeedbackGenerator().notificationOccurred(type)
    }
    static func selection() {
        UISelectionFeedbackGenerator().selectionChanged()
    }
}

/// Legacy alias kept for backward-compatibility with existing call-sites.
enum SidelinkHaptics {
    static func impact(_ style: UIImpactFeedbackGenerator.FeedbackStyle = .medium) {
        Haptics.impact(style)
    }

    static func success() {
        Haptics.notification(.success)
    }

    static func error() {
        Haptics.notification(.error)
    }

    static func selection() {
        Haptics.selection()
    }
}

// MARK: - Status Dot
struct StatusDot: View {
    let color: Color

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 8, height: 8)
    }
}

// MARK: - Accent Button Style
struct SidelinkButtonStyle: ButtonStyle {
    var tint: Color = .slAccent
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.bold())
            .foregroundStyle(Color.slOnAccent)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(tint, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .opacity(!isEnabled ? 0.4 : configuration.isPressed ? 0.8 : 1)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.easeOut(duration: 0.15), value: configuration.isPressed)
    }
}

extension ButtonStyle where Self == SidelinkButtonStyle {
    static var sidelink: SidelinkButtonStyle { SidelinkButtonStyle() }
    static func sidelink(tint: Color) -> SidelinkButtonStyle { SidelinkButtonStyle(tint: tint) }
}

extension View {
    /// The fill is dark in light and light in dark, so the words on it are white there and black here.
    func sidelinkProminentButton(tint: Color = .slAccent) -> some View {
        buttonStyle(.borderedProminent)
            .tint(tint)
            .foregroundStyle(Color.slOnAccent)
    }

    /// For the colour of a source, which can be any. iOS chooses what the words on it look like.
    @ViewBuilder
    func sidelinkProminentButton(customTint: Color?) -> some View {
        if let customTint {
            buttonStyle(.borderedProminent)
                .tint(customTint)
        } else {
            sidelinkProminentButton()
        }
    }
}

// MARK: - Safe base64 image decoder
/// Cap the amount of memory a server-delivered icon may consume. Deliberately
/// conservative: IPA icons in the wild are under 100 KB; a legitimately large
/// marketing artwork might approach 500 KB. Anything beyond 1 MiB is rejected
/// so a hostile or corrupt source manifest can't exhaust the iOS helper's
/// memory budget by shipping a 50 MB PNG. Decode happens off the main thread
/// on the caller's side via the `Task.detached(priority: .utility)` wrapper.
enum SidelinkImageDecoder {
    static let maxIconBytes = 1 * 1024 * 1024 // 1 MiB

    static func decodeBoundedBase64(_ base64: String?) -> UIImage? {
        guard let base64, !base64.isEmpty else { return nil }
        // Byte-length guard BEFORE allocating the decoded buffer: a base64 string
        // of length N decodes to ~ N * 3/4 bytes, so cap the input string at
        // `maxIconBytes * 4/3` to bound peak memory even in the attack case.
        let maxEncoded = (maxIconBytes * 4) / 3 + 16
        if base64.utf8.count > maxEncoded { return nil }
        guard let data = Data(base64Encoded: base64) else { return nil }
        if data.count > maxIconBytes { return nil }
        return UIImage(data: data)
    }

    static func safeBoundedData(_ data: Data?) -> Data? {
        guard let data, data.count <= maxIconBytes else { return nil }
        return data
    }
}

// MARK: - Pictures from a Source

/// The one way to load a picture that a source names. A bad source can write anything
/// there: http:// to something in the home network, data: with any content, file:.
/// Only https with a host is asked for. Everything else looks like a picture that did not load.
struct SourceImage<Content: View>: View {
    let url: String?
    @ViewBuilder let content: (AsyncImagePhase) -> Content

    var body: some View {
        if let url = SourceImageURL.checked(url) {
            AsyncImage(url: url, content: content)
        } else {
            content(.failure(URLError(.unsupportedURL)))
        }
    }
}

enum SourceImageURL {
    static func checked(_ string: String?) -> URL? { webAddress(string, schemes: ["https"]) }
}

/// The website a source names opens outside the app, so it has to be a website:
/// no phone number, no setting, and no link into another app.
enum SourceWebsiteURL {
    static func checked(_ string: String?) -> URL? { webAddress(string, schemes: ["https", "http"]) }
}

private func webAddress(_ string: String?, schemes: Set<String>) -> URL? {
    guard let string, let url = URL(string: string), let scheme = url.scheme?.lowercased(), schemes.contains(scheme), url.host?.isEmpty == false else { return nil }
    return url
}

// MARK: - Async Image with Placeholder
struct SidelinkAsyncImage: View {
    let url: String?
    var size: CGFloat = 60

    var body: some View {
        if let url = SourceImageURL.checked(url) {
            AsyncImage(url: url) { phase in
                switch phase {
                case .success(let image):
                    image.resizable().aspectRatio(contentMode: .fill)
                case .failure:
                    placeholderIcon
                default:
                    RoundedRectangle(cornerRadius: size * 0.22, style: .continuous)
                        .fill(.secondary.opacity(0.12))
                        .gradientShimmer()
                }
            }
            .appIconStyle(size: size)
        } else {
            placeholderIcon
        }
    }

    private var placeholderIcon: some View {
        RoundedRectangle(cornerRadius: size * 0.22, style: .continuous)
            .fill(.secondary.opacity(0.12))
            .frame(width: size, height: size)
            .overlay {
                Image(systemName: "app.fill")
                    .foregroundStyle(.secondary)
            }
    }
}

// MARK: - Pulsing Loading Indicator
struct PulsingLoadingView: View {
    var tint: Color = .slAccent
    var size: CGFloat = 48
    var label: String? = nil

    @State private var isAnimating = false

    var body: some View {
        VStack(spacing: 14) {
            ZStack {
                // Outer pulsing ring
                Circle()
                    .stroke(tint.opacity(0.25), lineWidth: 3)
                    .frame(width: size, height: size)
                    .scaleEffect(isAnimating ? 1.35 : 1.0)
                    .opacity(isAnimating ? 0.0 : 0.6)

                // Middle pulsing ring
                Circle()
                    .stroke(tint.opacity(0.35), lineWidth: 2.5)
                    .frame(width: size * 0.72, height: size * 0.72)
                    .scaleEffect(isAnimating ? 1.25 : 1.0)
                    .opacity(isAnimating ? 0.0 : 0.7)

                // Inner solid circle
                Circle()
                    .fill(
                        RadialGradient(
                            colors: [tint.opacity(0.9), tint.opacity(0.5)],
                            center: .center,
                            startRadius: 0,
                            endRadius: size * 0.25
                        )
                    )
                    .frame(width: size * 0.4, height: size * 0.4)
                    .scaleEffect(isAnimating ? 1.1 : 0.9)
            }

            if let label {
                Text(label)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.secondary)
            }
        }
        .onAppear {
            withAnimation(.easeInOut(duration: 1.2).repeatForever(autoreverses: true)) {
                isAnimating = true
            }
        }
    }
}

// MARK: - Empty State View
struct EmptyStateView: View {
    let icon: String
    let title: String
    let description: String
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil
    var tint: Color = .slAccent

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(spacing: 20) {
            ZStack {
                Circle()
                    .fill(tint.opacity(colorScheme == .dark ? 0.15 : 0.10))
                    .frame(width: 80, height: 80)
                Image(systemName: icon)
                    .font(.system(size: 32, weight: .medium))
                    .foregroundStyle(tint)
            }

            VStack(spacing: 8) {
                Text(title)
                    .font(.system(size: 20, weight: .bold, design: .rounded))
                    .foregroundStyle(.primary)
                    .multilineTextAlignment(.center)

                Text(description)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .lineLimit(3)
            }

            if let actionTitle, let action {
                Button(action: action) {
                    Text(actionTitle)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Color.slOnAccent)
                        .padding(.horizontal, 24)
                        .padding(.vertical, 12)
                        .background(tint, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
            }
        }
        .padding(32)
        .frame(maxWidth: .infinity)
    }
}
