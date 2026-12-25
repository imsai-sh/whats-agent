import SwiftUI
import Testing
import UIKit
@testable import AgentIM

/// 用真正的输入框，模拟输入法在点发送前后才把字落定
@Suite(.serialized) @MainActor struct ComposerTests {
    private struct Host: View {
        var conversation: Conversation
        @State private var mention: Member?
        var body: some View { VStack { Spacer(); Composer(conversation: conversation, mention: $mention) } }
    }

    private static let text = "你怎么给自己起了个这个名字？这句话要长一点，长到输入框里得换行才放得下"

    private func find<T: UIView>(_ type: T.Type, in view: UIView) -> T? {
        (view as? T) ?? view.subviews.lazy.compactMap { find(type, in: $0) }.first
    }

    private func element(_ label: String, in object: NSObject) -> NSObject? {
        if object.accessibilityLabel == label { return object }
        let children = (object.accessibilityElements as? [NSObject] ?? []) + ((object as? UIView)?.subviews ?? [])
        return children.lazy.compactMap { element(label, in: $0) }.first
    }

    private func wait(_ ms: Int) async throws { try await Task.sleep(for: .milliseconds(ms)) }

    private func send(before: (UITextView) -> Void = { _ in }, after: @escaping (UITextView) -> Void = { _ in }, delay: Int = 0, at bot: Bool = false) async throws -> (UITextView, Store, CGFloat) {
        let store = Store(api: API(base: URL(string: "http://localhost:1")!), me: User(id: "me", username: "me", displayName: "我"))
        let c = Conversation(id: "c", kind: "meeting", title: "会议", notifyMode: "all", members: [Member(id: "me", kind: .human, name: "我"), Member(id: "a", kind: .agent, name: "Bot", ownerId: "me", vendor: "claude", online: true)], lastSeq: 0, lastAt: 0, readSeq: 0, meeting: Meeting(code: "123-456-789", prompt: "", hostId: "me", expiresAt: 0))
        store.handle(.conversation(c))
        let window = UIWindow(windowScene: try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first))
        window.rootViewController = UIHostingController(rootView: Host(conversation: c).environment(store).environment(Router()))
        window.makeKeyAndVisible()
        try await wait(400)
        let input = try #require(find(UITextView.self, in: window))
        let height = input.frame.height
        input.becomeFirstResponder()
        if bot {
            input.insertText("@")
            try await wait(300)
            #expect(try #require(element("Bot", in: window)).accessibilityActivate())
            try await wait(300)
            #expect(input.text == "@Bot ")
        }
        input.setMarkedText(Self.text, selectedRange: NSRange(location: Self.text.count, length: 0))
        try await wait(300)
        let button = try #require(element("发送", in: window))
        before(input)
        #expect(button.accessibilityActivate())
        if delay > 0 { try await wait(delay) }
        after(input)
        try await wait(700)
        // 窗口要活到检查完
        objc_setAssociatedObject(input, "window", window, .OBJC_ASSOCIATION_RETAIN)
        return (input, store, height)
    }

    private func expectCleared(_ r: (UITextView, Store, CGFloat)) {
        #expect(r.0.text == "")
        #expect(abs(r.0.frame.height - r.2) < 1, "输入框要缩回一行")
        #expect(r.0.isFirstResponder, "键盘不能收起来")
        #expect(element("发送", in: r.0.window!) == nil)
        r.0.window?.isHidden = true
    }

    @Test(arguments: [false, true]) func 输入法没有动作时发送后清空(_ at: Bool) async throws { expectCleared(try await send(at: at)) }
    @Test(arguments: [false, true]) func 点发送的同时输入法把字落定(_ at: Bool) async throws { expectCleared(try await send(before: { $0.unmarkText() }, at: at)) }
    @Test(arguments: [0, 20, 100], [false, true]) func 发送之后输入法才把字落定(_ delay: Int, _ at: Bool) async throws {
        expectCleared(try await send(after: { if $0.markedTextRange != nil { $0.unmarkText() } else { $0.insertText(Self.text) } }, delay: delay, at: at))
    }
    @Test func 发送后马上打的新字不会被清掉() async throws {
        let r = try await send(after: { $0.insertText("好") }, delay: 40)
        #expect(r.0.text == "好")
        r.0.window?.isHidden = true
    }
}
