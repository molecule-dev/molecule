// swift-tools-version: 6.0
import PackageDescription

let modules = ["MoleculeCore", "MoleculeAuth", "MoleculeUI", "MoleculeFeatures"]
let package = Package(
  name: "Molecule",
  platforms: [.macOS(.v14), .iOS(.v17)],
  products: modules.map { .library(name: $0, targets: [$0]) },
  targets: [
    .systemLibrary(name: "CSQLite", pkgConfig: "sqlite3", providers: [.apt(["libsqlite3-dev"])]),
    .systemLibrary(name: "CZlib", pkgConfig: "zlib", providers: [.apt(["zlib1g-dev"])]),
    .systemLibrary(name: "COpenSSL", pkgConfig: "libcrypto", providers: [.apt(["libssl-dev"])]),
    .target(
      name: "MoleculeCore",
      dependencies: ["CSQLite", .target(name: "COpenSSL", condition: .when(platforms: [.linux]))],
      resources: [.copy("Resources")]),
    .target(name: "MoleculeAuth", dependencies: ["MoleculeCore"]),
    .target(name: "MoleculeUI", dependencies: ["MoleculeCore", "MoleculeAuth"]),
    .target(
      name: "MoleculeFeatures",
      dependencies: [
        "MoleculeCore", "MoleculeAuth", "MoleculeUI",
        .target(name: "CZlib", condition: .when(platforms: [.linux])),
      ]),
    .testTarget(name: "MoleculeTests", dependencies: modules.map { .byName(name: $0) }),
  ])
