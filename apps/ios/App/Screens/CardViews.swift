import SwiftUI

/// 任务卡片：做到哪一步了，实时更新
struct TaskCardView: View {
    @Environment(Store.self) private var store
    var m: Message
    var card: TaskCard
    var sender: Member?
    @State private var expanded = false
    @State private var runner = Runner()
    private static let recent = 4

    var body: some View {
        let offline = card.active && sender?.online == false
        let bot = Vendor.of(sender?.vendor).color
        let color = offline ? Theme.secondary : Theme.color(card.status, bot: bot)
        let steps = expanded ? card.steps : card.active ? Array(card.steps.suffix(Self.recent)) : []

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                ProgressRing(card: card, color: color).frame(width: 28, height: 28)
                VStack(alignment: .leading, spacing: 2) {
                    if card.echo != true { Text(card.title).font(.headline).lineLimit(3) }
                    HStack(spacing: 6) {
                        Text(offline ? "电脑已离线" : card.stopRequested == true && card.active ? "正在停止" : Format.taskStatus(card.status)).foregroundStyle(color)
                        TimelineView(.periodic(from: .now, by: 1)) { t in
                            let end = card.endedAt ?? (offline ? card.updatedAt : t.date.timeIntervalSince1970 * 1000)
                            Text(Format.duration(end - card.startedAt)).monospacedDigit().foregroundStyle(Theme.secondary).contentTransition(.numericText()).animation(.default, value: t.date)
                        }
                    }.font(.subheadline.weight(.medium))
                }
                Spacer(minLength: 0)
            }
            if !steps.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(steps) { s in
                        StepRow(step: s, color: color, last: s.id == steps.last?.id, live: card.active && !offline, detail: expanded)
                            .transition(.asymmetric(insertion: .move(edge: .bottom).combined(with: .opacity), removal: .opacity))
                    }
                }
                .padding(.top, 14).padding(.leading, 6)
                .clipped()
            }
            if let note = card.note ?? (offline ? "重新上线后会接着做" : nil) {
                Text(note).font(.subheadline).foregroundStyle(card.status == .failed ? Theme.red : Color.primary.opacity(0.85)).padding(.top, 12)
            }
            ErrorText(text: runner.error).padding(.top, 8)
            footer
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.raised, in: .rect(cornerRadius: 24, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 24, style: .continuous).strokeBorder(card.active && !offline ? .clear : Theme.line) }
        .livingBorder(color, radius: 24, active: card.active && !offline)
        .sensoryFeedback(trigger: card.status) { _, new in new == .done ? .success : new == .failed ? .error : nil }
        .animation(Theme.spring, value: expanded)
        .animation(Theme.spring, value: card)
    }

    @ViewBuilder private var footer: some View {
        let more = card.steps.count > (card.active ? Self.recent : 0)
        let canStop = card.active && card.stopRequested != true && sender?.ownerId == store.me.id
        if more || expanded || canStop {
            HStack {
                if more || expanded {
                    Button(expanded ? "收起" : "全部 \(card.steps.count) 步", systemImage: "chevron.down") { expanded.toggle() }.foregroundStyle(Theme.secondary)
                }
                Spacer()
                if canStop {
                    Button("停止", systemImage: "stop.fill") { runner.run { try await store.stopTask(m) } }.foregroundStyle(Theme.red).disabled(runner.busy)
                }
            }
            .font(.subheadline.weight(.medium)).buttonStyle(.plain).padding(.top, 14)
        }
    }
}

/// 回答下面：干了多久、做了哪几步
struct TraceView: View {
    var task: TaskTrace
    @State private var open = false
    var body: some View {
        if !task.steps.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Button("用了 \(Format.duration(task.endedAt - task.startedAt)) · \(task.steps.count) 步", systemImage: open ? "chevron.down" : "chevron.right") { open.toggle() }
                    .buttonStyle(.plain).font(.caption).foregroundStyle(Theme.secondary)
                if open {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(task.steps) { StepRow(step: $0, color: Theme.secondary, last: $0.id == task.steps.last?.id, live: false, detail: true) }
                    }.padding(.leading, 6)
                }
            }
            .animation(Theme.spring, value: open)
        }
    }
}

private struct StepRow: View {
    var step: TaskStep
    var color: Color
    var last: Bool
    var live: Bool
    var detail: Bool

    var body: some View {
        let running = step.status == .running && live
        HStack(alignment: .top, spacing: 14) {
            VStack(spacing: 0) {
                ZStack {
                    if running { Circle().fill(color).frame(width: 9, height: 9).phaseAnimator([0.7, 1.05]) { v, s in v.scaleEffect(s) } animation: { _ in .easeInOut(duration: 0.7) } }
                    else {
                        Image(systemName: step.status == .failed ? "xmark" : "checkmark").font(.system(size: 9, weight: .heavy))
                            .foregroundStyle(step.status == .failed ? Theme.red : color.opacity(0.9)).transition(.symbolEffect(.drawOn))
                    }
                }.frame(width: 16, height: 20)
                if !last { Rectangle().fill(color.opacity(0.25)).frame(width: 1.5).frame(maxHeight: .infinity) }
            }
            VStack(alignment: .leading, spacing: 6) {
                Text(step.label).font(.subheadline).foregroundStyle(running ? .primary : Theme.secondary).lineLimit(detail ? nil : 1).shimmer(running)
                if detail, let d = step.detail, !d.isEmpty {
                    Text(d).font(.system(.caption, design: .monospaced)).foregroundStyle(Theme.secondary)
                        .padding(8).frame(maxWidth: .infinity, alignment: .leading).background(Theme.sunken, in: .rect(cornerRadius: 9))
                }
            }.padding(.bottom, last ? 0 : 10)
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .combine)
        .accessibilityValue(running ? "进行中" : step.status == .failed ? "失败" : "完成")
    }
}

/// 决策卡片：Bot 等主人拿主意。批准要滑过去，免得误触
struct DecisionCardView: View {
    @Environment(Store.self) private var store
    var m: Message
    var card: DecisionCard
    var sender: Member?
    @State private var runner = Runner()
    @State private var expanded = false

    var body: some View {
        let pending = card.status == .pending
        let mine = card.ownerId == store.me.id
        let chosen = card.options.first { $0.id == card.choice }
        let color = pending ? Theme.amber : card.status == .cancelled ? Theme.secondary : chosen?.tone == "danger" ? Theme.red : Theme.green

        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: pending ? "hand.raised.fill" : card.status == .cancelled ? "minus.circle.fill" : chosen?.tone == "danger" ? "xmark.circle.fill" : "checkmark.circle.fill")
                    .foregroundStyle(color).contentTransition(.symbolEffect(.replace))
                    .symbolEffect(.wiggle, options: .repeat(.periodic(delay: 3)), isActive: pending && mine)
                Text(card.title).font(.headline)
            }
            if let d = card.detail, !d.isEmpty, !card.title.contains(d) {
                VStack(alignment: .leading, spacing: 8) {
                    Text(d).font(.system(.footnote, design: .monospaced)).lineSpacing(3).lineLimit(expanded ? nil : pending ? 12 : 3).textSelection(.enabled)
                    // 主人点头前要能看全，没显示完就明说
                    if !expanded, d.count > 200 || d.count(where: \.isNewline) > 5 {
                        Button("显示全部（\(d.count) 字）") { expanded = true }.font(.footnote.weight(.semibold)).foregroundStyle(Theme.link).buttonStyle(.plain)
                    }
                }
                    .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                    .background(Theme.sunken, in: .rect(cornerRadius: 14))
            }
            ErrorText(text: runner.error)
            if pending, mine { choices.transition(.blurReplace) } else {
                Text(pending ? "等 \(sender?.ownerName ?? "主人") 决定" : card.status == .cancelled ? "已取消" : "\(mine ? "你" : sender?.ownerName ?? "主人")选择了「\(chosen?.label ?? card.choice ?? "")」")
                    .font(.subheadline.weight(.medium)).foregroundStyle(color)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.raised, in: .rect(cornerRadius: 24, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 24, style: .continuous).strokeBorder(pending ? .clear : Theme.line) }
        .livingBorder(color, radius: 24, active: pending)
        .sensoryFeedback(trigger: card.status) { _, new in new == .decided ? .success : nil }
        .animation(Theme.spring, value: card.status)
    }

    @ViewBuilder private var choices: some View {
        let main = card.options.first { $0.tone == "primary" }
        let rest = card.options.filter { $0.id != main?.id }
        VStack(spacing: 10) {
            if let main { SlideToConfirm(title: "滑动\(main.label)", busy: runner.busy) { choose(main) } }
            let row = main == nil || rest.count > 2
            AnyLayout(row ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))) {
                ForEach(rest) { o in
                    Button { choose(o) } label: {
                        Text(o.label).font(.subheadline.weight(.semibold)).foregroundStyle(o.tone == "danger" ? Theme.red : .primary).frame(maxWidth: .infinity, minHeight: 28)
                    }.buttonStyle(.glass)
                }
            }.disabled(runner.busy)
        }
    }

    private func choose(_ o: DecisionOption) { runner.run { try await store.choose(m, o.id) } }
}

struct SlideToConfirm: View {
    var title: String
    var busy: Bool
    var action: () -> Void
    @State private var x: CGFloat = 0
    @State private var notch = 0
    @State private var fired = 0

    var body: some View {
        GeometryReader { geo in
            let knob: CGFloat = 48
            let end = geo.size.width - knob - 8
            let p = end > 0 ? x / end : 0
            ZStack(alignment: .leading) {
                Capsule().fill(Theme.solid.opacity(0.07))
                Capsule().fill(Theme.solid.opacity(0.18)).frame(width: x + knob + 8)
                Text(busy ? "正在提交" : title).font(.headline).foregroundStyle(Theme.solid).shimmer()
                    .frame(maxWidth: .infinity).padding(.leading, knob * 0.6).opacity(1 - p * 1.6)
                Circle().fill(Theme.solid)
                    .overlay {
                        Group { if busy { ProgressView().tint(Theme.onSolid) } else { Image(systemName: p > 0.95 ? "checkmark" : "chevron.right.2").contentTransition(.symbolEffect(.replace)) } }
                            .font(.headline.weight(.heavy)).foregroundStyle(Theme.onSolid)
                    }
                    .frame(width: knob, height: knob)
                    .offset(x: x + 4)
                    .gesture(DragGesture(minimumDistance: 4).onChanged { v in
                        guard !busy else { return }
                        x = min(max(0, v.translation.width), end)
                        notch = Int(p * 8)
                    }.onEnded { _ in
                        if x > end * 0.9 { withAnimation(Theme.spring) { x = end }; fired += 1; action() } else { withAnimation(Theme.spring) { x = 0 } }
                    })
            }
            .onChange(of: busy) { _, now in if !now { withAnimation(Theme.spring) { x = 0 } } }
        }
        .frame(height: 56)
        .sensoryFeedback(.impact(weight: .light), trigger: notch)
        .sensoryFeedback(.impact(weight: .heavy), trigger: fired)
        .accessibilityElement()
        .accessibilityLabel(title.replacing("滑动", with: ""))
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { action() }
    }
}

/// 从底部那一条展开：所有在做的、等我批的、刚做完的
struct CenterView: View {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router

    var body: some View {
        let pending = store.pending, running = store.running, finished = store.finished
        NavigationStack {
            ScrollView {
                // 不能用 LazyVStack：卡片从一段挪到另一段时，它会留着旧画面
                VStack(alignment: .leading, spacing: 14) {
                    section("等你决定", pending)
                    section("进行中", running)
                    section("最近完成", finished)
                }.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 18).padding(.bottom, 30)
            }
            .overlay { if pending.isEmpty, running.isEmpty, finished.isEmpty { ContentUnavailableView("还没有任务", systemImage: "sparkles", description: Text("给 Bot 发一句话，进度会显示在这里")) } }
            .background { Backdrop(live: running.first.map { Vendor.of($0.sender?.vendor).color }) }
            .navigationTitle("任务").navigationBarTitleDisplayMode(.inline)
            .animation(Theme.spring, value: pending.map(\.id) + running.map(\.id))
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder private func section(_ title: String, _ refs: [CardRef]) -> some View {
        if !refs.isEmpty {
            Text(title).font(.title3.bold()).padding(.top, 12)
            ForEach(refs) { ref in
                VStack(alignment: .leading, spacing: 8) {
                    Button { router.openChat(ref.conversation.id) } label: {
                        HStack(spacing: 8) {
                            if let s = ref.sender { Avatar(s, size: 22) }
                            Text(ref.conversation.isGroup ? "\(ref.sender?.name ?? "") · \(ref.conversation.title)" : ref.sender?.name ?? "").lineLimit(1)
                            Image(systemName: "chevron.right").font(.caption2.weight(.bold))
                        }.font(.subheadline).foregroundStyle(Theme.secondary)
                    }.buttonStyle(.plain)
                    switch ref.message.card {
                    case .task(let t): TaskCardView(m: ref.message, card: t, sender: ref.sender)
                    case .decision(let d): DecisionCardView(m: ref.message, card: d, sender: ref.sender)
                    case nil: EmptyView()
                    }
                }
            }
        }
    }
}
