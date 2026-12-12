import Foundation
import MoleculeFeatures

// Use the checked-out contract directly so new scenarios cannot be dropped by
// an out-of-date generated copy. Only SDK tests depend on the monorepo.
private let referenceCatalog = Result<FrameworkReference, Error> {
  let repository = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
  let source = repository.appendingPathComponent(
    "packages/app/frameworks/conformance/src/bindings/goldens.json")
  return try JSONDecoder().decode(FrameworkReference.self, from: Data(contentsOf: source))
}

func loadBindingReference() throws -> FrameworkReference {
  try referenceCatalog.get()
}
