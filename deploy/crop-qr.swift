// 从微信导出的群二维码图片里只裁出二维码，去掉群成员的名字和头像。在 Mac 上运行：
//   swift deploy/crop-qr.swift <图片> <输出.png>
import ImageIO
import UniformTypeIdentifiers
import Vision

let args = CommandLine.arguments
func fail(_ why: String) -> Never { fputs(why + "\n", stderr); exit(1) }

guard args.count == 3, let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: args[1]) as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { fail("打不开图片") }
func code(in image: CGImage) throws -> VNBarcodeObservation? {
    let request = VNDetectBarcodesRequest()
    request.symbologies = [.qr]
    try VNImageRequestHandler(cgImage: image).perform([request])
    return request.results?.first
}
guard let found = try code(in: image), found.payloadStringValue?.hasPrefix("https://weixin.qq.com/g/") == true else { fail("图片里没有微信群二维码") }
// Vision 的原点在左下角。四周留白，否则有的扫码软件认不出来
let box = VNImageRectForNormalizedRect(found.boundingBox, image.width, image.height)
let margin = box.width * 0.07
let crop = CGRect(x: box.minX, y: CGFloat(image.height) - box.maxY, width: box.width, height: box.height).insetBy(dx: -margin, dy: -margin).integral
guard let qr = image.cropping(to: crop), try code(in: qr)?.payloadStringValue == found.payloadStringValue else { fail("裁剪后扫不出来") }
guard let out = CGImageDestinationCreateWithURL(URL(fileURLWithPath: args[2]) as CFURL, UTType.png.identifier as CFString, 1, nil) else { fail("写不了文件") }
CGImageDestinationAddImage(out, qr, nil)
if !CGImageDestinationFinalize(out) { fail("写不了文件") }
