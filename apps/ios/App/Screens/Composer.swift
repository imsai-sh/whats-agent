import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

struct Composer: View {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    var conversation: Conversation
    @Binding var mention: Member?
    @State private var text = ""
    @State private var files: [OutgoingFile] = []
    @State private var photos: [PhotosPickerItem] = []
    @State private var pickingPhotos = false
    @State private var pickingFile = false
    @State private var error: String?
    @State private var sent = 0
    @FocusState private var focused: Bool
    @Namespace private var glass

    var body: some View {
        let people = suggestions
        VStack(spacing: 8) {
            if !people.isEmpty { mentions(people).transition(.move(edge: .bottom).combined(with: .opacity)) }
            if !files.isEmpty { previews.transition(.move(edge: .bottom).combined(with: .opacity)) }
            ErrorText(text: error).padding(.horizontal, 20)
            GlassEffectContainer(spacing: 10) {
                HStack(alignment: .bottom, spacing: 10) {
                    // 会议里只能发文字
                    if conversation.meeting == nil {
                        Menu {
                            Button("照片", systemImage: "photo") { pickingPhotos = true }
                            Button("文件", systemImage: "folder") { pickingFile = true }
                        } label: {
                            Image(systemName: "plus").font(.title3.weight(.semibold)).foregroundStyle(.primary).frame(width: 22, height: 32)
                        }
                        // 菜单只能用系统的玻璃按钮：外面套 glassEffect 的话，展开后里面的选项点不动
                        .menuStyle(.button).buttonStyle(.glass).buttonBorderShape(.circle)
                        .accessibilityLabel("添加")
                    }

                    HStack(alignment: .bottom, spacing: 0) {
                        TextField(placeholder, text: $text, axis: .vertical)
                            .lineLimit(1...7)
                            .focused($focused)
                            .padding(.leading, 18).padding(.trailing, conversation.isGroup ? 0 : 18).padding(.vertical, 12)
                            .frame(minHeight: 46)
                        if conversation.isGroup {
                            Button(action: startMention) { Image(systemName: "at").font(.title3.weight(.medium)).foregroundStyle(Theme.secondary).frame(width: 46, height: 46).contentShape(.rect) }
                                .buttonStyle(.plain)
                                .accessibilityLabel("点名")
                        }
                    }
                    .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 23)).glassEffectID("field", in: glass)

                    if canSend {
                        Button(action: send) { Image(systemName: "arrow.up").font(.title3.weight(.bold)).foregroundStyle(Theme.onSolid).frame(width: 46, height: 46).contentShape(.circle) }
                            .buttonStyle(.plain)
                            .glassEffect(.regular.tint(Theme.solid).interactive(), in: .circle).glassEffectID("send", in: glass)
                            .accessibilityLabel("发送")
                    }
                }
            }
            .padding(.horizontal, 14).padding(.bottom, 8)
        }
        .animation(Theme.spring, value: canSend)
        .animation(Theme.spring, value: people.map(\.id))
        .animation(Theme.spring, value: files.map(\.id))
        .sensoryFeedback(.impact(weight: .medium), trigger: sent)
        .photosPicker(isPresented: $pickingPhotos, selection: $photos, maxSelectionCount: 9, matching: .images)
        .fileImporter(isPresented: $pickingFile, allowedContentTypes: [.item], allowsMultipleSelection: true, onCompletion: importFiles)
        .onChange(of: photos) { loadPhotos() }
        .onChange(of: mention) {
            guard let m = mention else { return }
            text += (text.isEmpty || text.last == " " ? "" : " ") + "@\(m.name) "
            (mention, focused) = (nil, true)
        }
        .onAppear { text = router.drafts[conversation.id] ?? "" }
        .onDisappear { router.drafts[conversation.id] = text }
    }

    private var placeholder: String { conversation.isGroup ? "说点什么，@ 可以点名" : "发给 \(conversation.title(for: store.me.id))" }
    private var canSend: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !files.isEmpty }

    /// 正在输入的 @ 后面那几个字
    private var partial: String? {
        guard conversation.isGroup, let at = text.lastIndex(of: "@") else { return nil }
        let rest = text[text.index(after: at)...]
        return rest.count <= 20 && !rest.contains(where: \.isWhitespace) ? String(rest) : nil
    }

    private var suggestions: [Member] {
        guard let partial else { return [] }
        return conversation.members.filter { $0.id != store.me.id && (partial.isEmpty || $0.name.localizedCaseInsensitiveContains(partial)) }.sorted { $0.kind == .agent && $1.kind != .agent }
    }

    /// 点 @ 按钮：在末尾补一个 @，弹出可以点名的人。已经在选人了就不再补
    private func startMention() {
        if partial != "" { text += (text.isEmpty || text.last?.isWhitespace == true ? "" : " ") + "@" }
        focused = true
    }

    private func mentions(_ people: [Member]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(people) { m in
                    Button {
                        text = text[..<text.lastIndex(of: "@")!] + "@\(m.name) "
                    } label: {
                        HStack(spacing: 8) { Avatar(m, size: 28); BotName(name: m.name, machine: store.agent(m.id)?.machine).font(.subheadline.weight(.medium)) }.padding(.leading, 6).padding(.trailing, 14).padding(.vertical, 6)
                    }
                    .buttonStyle(.plain).glassEffect(.regular.interactive(), in: .capsule)
                }
            }.padding(.horizontal, 14)
        }.scrollClipDisabled()
    }

    private var previews: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(files) { f in
                    Group {
                        if let p = f.preview { Image(uiImage: p).resizable().scaledToFill() }
                        else { VStack(spacing: 6) { Image(systemName: "doc.fill").font(.title3); Text(f.name).font(.caption2).lineLimit(1) }.padding(8).frame(maxWidth: .infinity, maxHeight: .infinity).background(Theme.bubble) }
                    }
                    .frame(width: 78, height: 78).clipShape(.rect(cornerRadius: 16))
                    .overlay(alignment: .topTrailing) {
                        Button { files.removeAll { $0.id == f.id } } label: { Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette).foregroundStyle(.white, .black.opacity(0.6)).font(.title3).padding(4) }
                            .accessibilityLabel("移除 \(f.name)")
                    }
                }
            }.padding(.horizontal, 14)
        }
    }

    private func send() {
        let echo = SentEcho(text)
        store.send(conversation.id, text.trimmingCharacters(in: .whitespacesAndNewlines), files)
        (text, files, error) = ("", [], nil)
        sent += 1
        Task { await echo?.clear($text) }
        // 第一次发消息时再问：这时候人才明白通知是用来等回复的
        // 等气泡升到位，别让系统弹窗盖住它
        Task {
            try? await Task.sleep(for: .seconds(1))
            await store.enablePush(ask: true)
        }
    }

    private func loadPhotos() {
        let picked = photos
        guard !picked.isEmpty else { return }
        photos = []
        Task {
            for item in picked {
                guard let data = try? await item.loadTransferable(type: Data.self), let f = await Self.photo(data) else { error = "有照片读不出来"; continue }
                files.append(f)
            }
        }
    }

    /// 原图太大，缩到够看清的尺寸再发。顺带去掉拍摄地点等信息
    @concurrent nonisolated private static func photo(_ data: Data) async -> OutgoingFile? {
        guard let image = UIImage(data: data) else { return nil }
        let k = min(1, 2048 / max(image.size.width, image.size.height))
        let size = CGSize(width: image.size.width * k, height: image.size.height * k)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let small = UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        guard let jpeg = small.jpegData(compressionQuality: 0.85) else { return nil }
        return OutgoingFile(name: "照片.jpg", mime: "image/jpeg", data: jpeg, preview: small)
    }

    private func importFiles(_ result: Result<[URL], Error>) {
        guard case .success(let urls) = result else { return }
        for url in urls {
            guard url.startAccessingSecurityScopedResource() else { continue }
            defer { url.stopAccessingSecurityScopedResource() }
            guard let data = try? Data(contentsOf: url), data.count <= 50 * 1024 * 1024 else { error = "「\(url.lastPathComponent)」读不出来或超过 50 MB"; continue }
            let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
            files.append(OutgoingFile(name: url.lastPathComponent, mime: mime, data: data, preview: mime.hasPrefix("image/") ? UIImage(data: data) : nil))
        }
    }
}

/// 中文和语音输入法常在点发送的前后才把字落定，刚发出去的话就会留在、或者回到输入框里：
/// 落定和清空赶在同一轮时，SwiftUI 会漏掉清空，`text` 已经空了，框里还有字。所以发完再看几眼真正的输入框
private struct SentEcho {
    private let input: UITextView
    private let texts: Set<String>

    init?(_ sent: String) {
        guard let input = UIResponder.first as? UITextView else { return nil }
        self.input = input
        // 还没落定的那几个字，清空后可能单独回来
        let composing = input.markedTextRange.flatMap(input.text(in:))
        texts = Set([sent, input.text, composing].compactMap(\.self).filter { !$0.isEmpty })
    }

    /// 只清刚发出去的那几句，新打的字不动
    func clear(_ text: Binding<String>) async {
        for delay in [0, 30, 70, 100, 200] {
            try? await Task.sleep(for: .milliseconds(delay))
            guard texts.contains(input.text), let all = input.textRange(from: input.beginningOfDocument, to: input.endOfDocument) else { continue }
            input.unmarkText()
            // `text` 可能本来就是空的，再设成空 SwiftUI 不会重排，框还是好几行高。先换成一个空格，让它看到变化
            input.replace(all, withText: " ")
            try? await Task.sleep(for: .milliseconds(20))
            if text.wrappedValue == " " { text.wrappedValue = "" }
        }
    }
}

private extension UIResponder {
    private static weak var found: UIResponder?
    static var first: UIResponder? {
        found = nil
        UIApplication.shared.sendAction(#selector(report), to: nil, from: nil, for: nil)
        return found
    }
    @objc func report() { Self.found = self }
}
