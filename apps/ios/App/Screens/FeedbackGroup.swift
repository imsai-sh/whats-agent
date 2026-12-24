import Photos
import SwiftUI

/// 微信用户反馈群。二维码会过期，由服务器换（deploy/aliyun.mjs group）
nonisolated struct FeedbackGroup: Decodable, Equatable, Sendable {
    /// 在这天之前有效，如 2026-12-31
    var expires: String

    var until: String {
        let parts = expires.split(separator: "-").compactMap { Int($0) }
        return parts.count == 3 ? "\(parts[1]) 月 \(parts[2]) 日前有效" : ""
    }
}

/// 手机扫不了自己屏幕上的码，所以要能存进相册，再到微信里选
struct FeedbackGroupView: View {
    @Environment(Store.self) private var store
    var group: FeedbackGroup
    @State private var image: Data?
    @State private var saved = false
    @State private var runner = Runner()

    var body: some View {
        VStack(spacing: 20) {
            Text("用户反馈群").font(.title2.bold())
            Text("遇到问题、想要什么功能，进群直接说。").font(.subheadline).foregroundStyle(Theme.secondary)
            Group {
                if let image, let qr = UIImage(data: image) {
                    Image(uiImage: qr).resizable().scaledToFit().padding(12).background(Color(white: 0.98), in: .rect(cornerRadius: 28)).transition(.blurReplace)
                        .accessibilityLabel("微信用户反馈群二维码")
                } else { RoundedRectangle(cornerRadius: 28).fill(Theme.raised).overlay { if runner.busy { ProgressView() } } }
            }
            .frame(width: 240, height: 240)
            Text(saved ? "已存进相册。打开微信「扫一扫」，点右下角「相册」选它。" : "存进相册，再用微信「扫一扫」从相册里选。\n\(group.until)")
                .font(.footnote).foregroundStyle(Theme.secondary).multilineTextAlignment(.center)
            Button(saved ? "已保存" : "保存到相册") { save() }.buttonStyle(SolidStyle()).disabled(image == nil || saved || runner.busy)
            ErrorText(text: runner.error)
        }
        .padding(.horizontal, 24).padding(.top, 28)
        .frame(maxHeight: .infinity, alignment: .top)
        .animation(Theme.spring, value: image).animation(Theme.spring, value: saved)
        .sensoryFeedback(.success, trigger: saved)
        .onAppear { if image == nil { runner.run { image = try await store.api.groupImage() } } }
    }

    private func save() {
        guard let image else { return }
        runner.run {
            guard await PHPhotoLibrary.requestAuthorization(for: .addOnly) == .authorized else {
                throw APIError(status: 0, code: "photos", message: "没有相册权限。可以在系统设置里打开，或者直接截图。")
            }
            try await PHPhotoLibrary.shared().performChanges { @Sendable in
                PHAssetCreationRequest.forAsset().addResource(with: .photo, data: image, options: nil)
            }
            saved = true
        }
    }
}
