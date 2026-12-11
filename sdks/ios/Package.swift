// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "PulseKit",
    platforms: [.iOS(.v16), .macOS(.v13)],
    products: [.library(name: "PulseKit", targets: ["PulseKit"])],
    targets: [
        .target(name: "PulseKit", resources: [.copy("PrivacyInfo.xcprivacy")]),
        .testTarget(name: "PulseKitTests", dependencies: ["PulseKit"]),
    ]
)
