// swift-tools-version: 6.0
import PackageDescription

let modules = ["MoleculeCore", "MoleculeAuth", "MoleculeUI", "MoleculeFeatures"]
let package = Package(
  name: "Molecule",
  platforms: [.macOS(.v14), .iOS(.v17)],
  products: modules.map { .library(name: $0, targets: [$0]) },
  targets: [
    .target(name: "MoleculeCore", resources: [.copy("Resources")]),
    .target(name: "MoleculeAuth", dependencies: ["MoleculeCore"]),
    .target(name: "MoleculeUI", dependencies: ["MoleculeCore", "MoleculeAuth"]),
    .target(
      name: "MoleculeFeatures", dependencies: ["MoleculeCore", "MoleculeAuth", "MoleculeUI"]),
    .testTarget(name: "MoleculeTests", dependencies: modules.map { .byName(name: $0) }),
  ])
