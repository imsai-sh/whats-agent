import ActivityKit
import SwiftUI
import WidgetKit

@main
struct AgentIMWidgets: WidgetBundle {
    var body: some Widget { TaskLiveActivity() }
}

struct TaskLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: TaskActivity.self) { ctx in
            LockScreen(attributes: ctx.attributes, state: ctx.state, stale: ctx.isStale)
                .activityBackgroundTint(Color(red: 0.03, green: 0.04, blue: 0.06).opacity(0.85))
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { ctx in
            let look = Look(ctx.state.status, ctx.attributes.vendor)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    BotIcon(vendor: ctx.attributes.vendor, size: 44).padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Clock(attributes: ctx.attributes, state: ctx.state).font(.title3.weight(.semibold)).foregroundStyle(look.color).padding(.trailing, 4)
                }
                DynamicIslandExpandedRegion(.center) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(ctx.attributes.bot).font(.caption).foregroundStyle(.secondary)
                        Text(ctx.state.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 8) {
                        StepLine(state: ctx.state, stale: ctx.isStale, look: look)
                        Segments(state: ctx.state, color: look.color)
                    }.padding(.horizontal, 4)
                }
            } compactLeading: {
                BotIcon(vendor: ctx.attributes.vendor, size: 22)
            } compactTrailing: {
                if ctx.state.status == "running" {
                    Clock(attributes: ctx.attributes, state: ctx.state).font(.caption.weight(.semibold)).foregroundStyle(look.color).frame(maxWidth: 44)
                } else {
                    Image(systemName: look.icon).foregroundStyle(look.color)
                }
            } minimal: {
                BotIcon(vendor: ctx.attributes.vendor, size: 20)
            }
            .keylineTint(look.color)
            .widgetURL(URL(string: "agentim://c/\(ctx.attributes.conversationId)"))
        }
    }
}

private struct Look {
    var color: Color
    var icon: String
    var label: String

    init(_ status: String, _ vendor: String) {
        switch status {
        case "waiting": (color, icon, label) = (Color(red: 1, green: 0.72, blue: 0.3), "hand.raised.fill", "等你批准")
        case "done": (color, icon, label) = (Color(red: 0.31, green: 0.85, blue: 0.56), "checkmark.circle.fill", "完成")
        case "failed": (color, icon, label) = (Color(red: 1, green: 0.45, blue: 0.45), "xmark.circle.fill", "失败")
        case "stopped": (color, icon, label) = (.gray, "stop.circle.fill", "已停止")
        default: (color, icon, label) = (Self.tint(vendor), "sparkle", "进行中")
        }
    }

    private static func tint(_ vendor: String) -> Color {
        switch vendor {
        case "claude", "duet": Color(red: 0.95, green: 0.54, blue: 0.4)
        case "codex": Color(red: 0.52, green: 0.52, blue: 1)
        case "openclaw": Color(red: 1, green: 0.42, blue: 0.39)
        case "muse", "dots", "doubao", "antigravity", "dsh", "workbuddy": Color(red: 0.38, green: 0.64, blue: 1)
        default: Color(red: 0.86, green: 0.89, blue: 0.93)
        }
    }
}

private struct BotIcon: View {
    var vendor: String
    var size: CGFloat
    var body: some View {
        Group {
            if vendor == "custom" { Image(systemName: "sparkle").resizable().scaledToFit().padding(size * 0.2) }
            else { Image("Vendors/\(vendor)").resizable().scaledToFill() }
        }
        .frame(width: size, height: size)
        .clipShape(.rect(cornerRadius: size * 0.3, style: .continuous))
    }
}

private struct Clock: View {
    var attributes: TaskActivity
    var state: TaskActivity.ContentState
    var body: some View {
        Group {
            if let end = state.endedAt {
                Text(Duration.seconds(max(0, end.timeIntervalSince(attributes.startedAt))).formatted(.time(pattern: .minuteSecond)))
            } else {
                Text(timerInterval: attributes.startedAt...attributes.startedAt.addingTimeInterval(8 * 3600), countsDown: false)
            }
        }
        .monospacedDigit().multilineTextAlignment(.trailing)
    }
}

private struct StepLine: View {
    var state: TaskActivity.ContentState
    var stale: Bool
    var look: Look
    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: look.icon).foregroundStyle(look.color)
            Text(stale && state.endedAt == nil ? "打开 App 查看最新进度" : state.step.isEmpty ? look.label : state.step).lineLimit(1).contentTransition(.numericText())
            Spacer(minLength: 0)
            if state.total > 0 { Text("\(state.done)/\(state.total)").monospacedDigit().foregroundStyle(.secondary) }
        }.font(.footnote)
    }
}

/// 每一步是一段
private struct Segments: View {
    var state: TaskActivity.ContentState
    var color: Color
    var body: some View {
        HStack(spacing: 3) {
            let n = min(max(state.total, 1), 14)
            let filled = state.total == 0 ? 0 : Int((Double(state.done) / Double(state.total) * Double(n)).rounded(.down))
            ForEach(0..<n, id: \.self) { i in Capsule().fill(i < filled ? color : color.opacity(0.22)).frame(height: 4) }
        }
    }
}

private struct LockScreen: View {
    var attributes: TaskActivity
    var state: TaskActivity.ContentState
    var stale: Bool
    var body: some View {
        let look = Look(state.status, attributes.vendor)
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                BotIcon(vendor: attributes.vendor, size: 42)
                VStack(alignment: .leading, spacing: 2) {
                    Text(attributes.bot).font(.caption).foregroundStyle(.secondary)
                    Text(state.title).font(.headline).lineLimit(1)
                }
                Spacer()
                Clock(attributes: attributes, state: state).font(.title3.weight(.semibold)).foregroundStyle(look.color).frame(maxWidth: 80)
            }
            StepLine(state: state, stale: stale, look: look)
            Segments(state: state, color: look.color)
        }
        .padding(16)
        .foregroundStyle(.white)
        .widgetURL(URL(string: "agentim://c/\(attributes.conversationId)"))
    }
}
