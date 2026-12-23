import ActivityKit
import Foundation

/// 灵动岛和锁屏上的任务进度
nonisolated struct TaskActivity: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        /// running / waiting / done / failed / stopped
        var status: String
        var title: String
        var step: String
        var done: Int
        var total: Int
        var endedAt: Date?
    }

    var bot: String
    var vendor: String
    var conversationId: String
    var startedAt: Date
}
