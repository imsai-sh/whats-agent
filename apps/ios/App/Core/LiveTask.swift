import ActivityKit
import Foundation

/// 把正在进行的任务放到灵动岛和锁屏上。同一时间只跟一个，做完再换下一个
enum LiveTask {
    private static var current: (id: String, activity: Activity<TaskActivity>, state: TaskActivity.ContentState)?

    /// 没连着服务器时进度会停住，过了这个时间界面会提示打开 App 查看
    private static let staleAfter: TimeInterval = 90

    static func sync(running: CardRef?, card: (String) -> TaskCard?) {
        if let (id, activity, old) = current {
            guard let task = card(id) else { return end(activity, old) }
            let state = state(of: task)
            if task.active {
                guard state != old else { return }
                current?.state = state
                update(activity, state)
            } else {
                end(activity, state)
            }
        }
        guard current == nil, let running, case .task(let task)? = running.message.card, let bot = running.sender, ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        let attributes = TaskActivity(bot: bot.name, vendor: bot.vendor ?? "custom", conversationId: running.conversation.id, startedAt: Format.date(task.startedAt))
        let state = state(of: task)
        // 在后台时系统不让新开，下次回到前台再试
        guard let activity = try? Activity.request(attributes: attributes, content: content(state)) else { return }
        current = (running.id, activity, state)
    }

    /// 上次退出时留下的，内容已经过时
    static func clear() {
        for a in Activity<TaskActivity>.activities where a.id != current?.activity.id {
            let id = a.id
            Task.detached { await Activity<TaskActivity>.activities.first { $0.id == id }?.end(nil, dismissalPolicy: .immediate) }
        }
    }

    private static func state(of t: TaskCard) -> TaskActivity.ContentState {
        .init(status: t.status.rawValue, title: t.title, step: t.active ? t.steps.last?.label ?? "" : t.note ?? "", done: t.doneSteps, total: t.steps.count,
              endedAt: t.endedAt.map(Format.date))
    }

    private static func content(_ s: TaskActivity.ContentState) -> ActivityContent<TaskActivity.ContentState> {
        .init(state: s, staleDate: .now + staleAfter, relevanceScore: s.status == "waiting" ? 100 : 50)
    }

    private static func update(_ a: Activity<TaskActivity>, _ s: TaskActivity.ContentState) {
        let id = a.id, content = content(s)
        Task.detached { await Activity<TaskActivity>.activities.first { $0.id == id }?.update(content) }
    }

    private static func end(_ a: Activity<TaskActivity>, _ s: TaskActivity.ContentState) {
        current = nil
        let id = a.id, content = ActivityContent(state: s, staleDate: nil)
        Task.detached { await Activity<TaskActivity>.activities.first { $0.id == id }?.end(content, dismissalPolicy: .after(.now + 20)) }
    }
}
