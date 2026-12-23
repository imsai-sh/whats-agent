import SwiftUI

extension Color {
    nonisolated init(hex: UInt32, _ alpha: Double = 1) {
        self.init(.sRGB, red: Double(hex >> 16 & 0xff) / 255, green: Double(hex >> 8 & 0xff) / 255, blue: Double(hex & 0xff) / 255, opacity: alpha)
    }

    /// 跟随浅色、深色外观。SwiftUI 会在后台线程取色，不能限定在主线程
    nonisolated init(light: Color, dark: Color) {
        let (light, dark) = (UIColor(light), UIColor(dark))
        self.init(uiColor: UIColor { $0.userInterfaceStyle == .dark ? dark : light })
    }
    nonisolated init(light: UInt32, dark: UInt32) { self.init(light: Color(hex: light), dark: Color(hex: dark)) }
}

/// 外观设置。直接设在窗口上，弹出的面板也一起变
enum Appearance: String, CaseIterable {
    static let key = "appearance"
    case system = "跟随系统", light = "浅色", dark = "深色"

    func apply() {
        let style: UIUserInterfaceStyle = switch self { case .system: .unspecified; case .light: .light; case .dark: .dark }
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes { scene.windows.forEach { $0.overrideUserInterfaceStyle = style } }
    }
}

/// 界面本身只有石墨灰和黑白，颜色只来自 Bot 的图标和状态
enum Theme {
    static let ink = Color(light: 0xF1F1F4, dark: 0x0A0A0C)
    static let raised = Color(light: 0xFFFFFF, dark: 0x161618)
    static let bubble = Color(light: 0xFFFFFF, dark: 0x1A1A1D)
    /// 我发的消息
    static let mine = Color(light: 0xDFE0E6, dark: 0x33343A)
    static let line = Color.primary.opacity(0.08)
    /// 小块的底色：标签、按下的行
    static let fill = Color.primary.opacity(0.07)
    /// 凹下去的区域：代码、命令
    static let sunken = Color(light: .black.opacity(0.05), dark: .black.opacity(0.38))
    /// 主要操作：浅色下黑底白字，深色下白底黑字，全局只有这一种强调
    static let solid = Color(light: 0x1C1C1F, dark: 0xF2F2F4)
    static let onSolid = Color(light: 0xFFFFFF, dark: 0x000000)
    static let shadow = Color(light: .black.opacity(0.16), dark: .black.opacity(0.45))
    static let secondary = Color(light: 0x6B6B73, dark: 0x9A9AA2)
    static let link = Color(light: 0x2D5CC0, dark: 0xAFC3EE)
    static let amber = Color(light: 0x9A6108, dark: 0xE8B267)
    static let green = Color(light: 0x1D8450, dark: 0x62C592)
    static let red = Color(light: 0xC5323A, dark: 0xEE7F7F)

    static let spring = Animation.spring(duration: 0.45, bounce: 0.22)
    static let soft = Animation.smooth(duration: 0.7)
    /// 聊天里新消息升上来：快，几乎不回弹
    static let rise = Animation.spring(response: 0.34, dampingFraction: 0.84)

    static func color(_ s: TaskCard.Status, bot: Color) -> Color {
        switch s {
        case .running: bot
        case .waiting: amber
        case .done: green
        case .failed: red
        case .stopped: secondary
        }
    }
}

/// 背景：一束柔和的顶光，照在石墨底或浅灰底上。平时是中性的白光、静止不动；live 时微微带上正在干活的 Bot 的颜色，缓缓呼吸
struct Backdrop: View {
    var live: Color?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let tint = Color(light: 0xFFFFFF, dark: 0xDDE3F0).mix(with: live ?? .white, by: live == nil ? 0 : 0.22)
        TimelineView(.animation(minimumInterval: 1 / 30, paused: live == nil || reduceMotion)) { time in
            let t = live == nil ? 0 : time.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 10_000)
            Rectangle()
                .fill(Theme.ink)
                .visualEffect { [power = scheme == .light ? 0.9 : live == nil ? 0.15 : 0.18] content, proxy in
                    content.colorEffect(ShaderLibrary.toplight(.float2(proxy.size), .float(t), .color(tint), .float(power)))
                }
        }
        .ignoresSafeArea()
        .accessibilityHidden(true)
    }
}

extension View {
    /// 一道光从文字上扫过，表示正在进行
    func shimmer(_ active: Bool = true) -> some View { modifier(Shimmer(active: active)) }

    /// 沿边框转动的光，表示这里有活动
    func livingBorder(_ color: Color, radius: CGFloat, active: Bool = true, width: CGFloat = 1) -> some View {
        overlay { if active { LivingBorder(color: color, radius: radius, width: width).allowsHitTesting(false) } }
    }

    func card(_ radius: CGFloat = 22) -> some View {
        background(Theme.raised, in: .rect(cornerRadius: radius)).overlay { RoundedRectangle(cornerRadius: radius).strokeBorder(Theme.line) }
    }
}

private struct Shimmer: ViewModifier {
    var active: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        if active, !reduceMotion {
            TimelineView(.animation(minimumInterval: 1 / 40)) { time in
                let x = time.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.9) / 1.9 * 2.2 - 0.6
                content.mask {
                    LinearGradient(stops: [.init(color: .white.opacity(0.5), location: 0), .init(color: .white, location: 0.5), .init(color: .white.opacity(0.5), location: 1)],
                                   startPoint: UnitPoint(x: x - 0.4, y: 0.4), endPoint: UnitPoint(x: x + 0.4, y: 0.6))
                }
            }
        } else {
            content
        }
    }
}

private struct LivingBorder: View {
    var color: Color
    var radius: CGFloat
    var width: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 40, paused: reduceMotion)) { time in
            let angle = Angle.degrees(time.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 3.6) / 3.6 * 360)
            let sweep = AngularGradient(stops: [
                .init(color: color.opacity(0.12), location: 0), .init(color: color.opacity(0.12), location: 0.55),
                .init(color: color.opacity(0.9), location: 0.9), .init(color: color.opacity(0.12), location: 1),
            ], center: .center, angle: angle)
            RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(sweep, lineWidth: width)
        }
        .accessibilityHidden(true)
    }
}

struct SolidStyle: ButtonStyle {
    var wide = false
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .fontWeight(.semibold).foregroundStyle(Theme.onSolid).tint(Theme.onSolid)
            .frame(maxWidth: wide ? .infinity : nil)
            .padding(.horizontal, 18).padding(.vertical, wide ? 15 : 10)
            .background(Theme.solid, in: .capsule)
            .contentShape(.capsule)
            .opacity(enabled ? 1 : 0.35)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(Theme.spring, value: configuration.isPressed)
    }
}

/// 主按钮
struct PrimaryButton: View {
    var title: String
    var icon: String?
    var busy = false
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                if busy { ProgressView() } else if let icon { Image(systemName: icon) }
                Text(title)
            }.font(.headline)
        }
        .buttonStyle(SolidStyle(wide: true))
        .disabled(busy)
    }
}

/// 执行异步操作，记下忙碌和出错状态
@Observable
final class Runner {
    var busy = false
    var error: String?

    func run(_ work: @escaping () async throws -> Void) {
        guard !busy else { return }
        busy = true
        error = nil
        Task {
            do { try await work() } catch is CancellationError {} catch { self.error = error.localizedDescription }
            busy = false
        }
    }
}

struct ErrorText: View {
    var text: String?
    var body: some View {
        if let text {
            Label(text, systemImage: "exclamationmark.circle.fill")
                .font(.footnote).foregroundStyle(Theme.red)
                .frame(maxWidth: .infinity, alignment: .leading)
                .transition(.blurReplace)
        }
    }
}

struct CopyButton: View {
    var text: String
    var label: String?
    @State private var copies = 0
    @State private var copied = false

    var body: some View {
        Button {
            UIPasteboard.general.string = text
            copies += 1
            copied = true
        } label: {
            let icon = Image(systemName: copied ? "checkmark" : "doc.on.doc").contentTransition(.symbolEffect(.replace))
            Group {
                // 用 Label：放在列表里时，图标和文字会跟其他行对齐
                if let label { Label { Text(copied ? "已复制" : label).contentTransition(.numericText()) } icon: { icon } } else { icon }
            }
            .frame(minWidth: 32, minHeight: 32)
            .contentShape(.rect)
        }
        .accessibilityLabel(copied ? "已复制" : label ?? "复制")
        .animation(Theme.spring, value: copied)
        .sensoryFeedback(.success, trigger: copies)
        .task(id: copies) {
            guard copied else { return }
            try? await Task.sleep(for: .seconds(1.6))
            copied = false
        }
    }
}
