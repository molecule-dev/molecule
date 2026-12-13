#if canImport(SwiftUI)
  import Foundation
  import SwiftUI
  import UniformTypeIdentifiers
  import MoleculeCore
  import MoleculeUI

  public struct MoleculeMarkdown: View {
    @Environment(\.moleculeTheme) private var theme
    private let document: MarkdownDocument
    public init(_ document: MarkdownDocument) { self.document = document }

    private func render(_ source: String) -> Text {
      do {
        let attributed = try AttributedString(
          markdown: source, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))
        return Text(attributed)
      } catch { return Text(verbatim: source) }
    }

    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        ForEach(document.blocks.indices, id: \.self) { i in
          let block = document.blocks[i]
          if let heading = block.heading {
            render(block.text).font(theme.headingFont).accessibilityAddTraits(.isHeader).id(
              heading.id)
          } else if block.isCode {
            Text(verbatim: block.text).font(theme.codeFont).textSelection(.enabled)
          } else {
            render(block.text).font(theme.bodyFont)
          }
        }
      }
      .environment(
        \.openURL,
        OpenURLAction { url in
          MarkdownDocument.accepts(url.absoluteString) ? .systemAction : .discarded
        }
      )
      .tint(theme.color("primary"))
    }
  }

  public struct MoleculeCodeEditor: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var workspace: CodeWorkspace
    private let onError: (Error) -> Void
    public init(workspace: Binding<CodeWorkspace>, onError: @escaping (Error) -> Void) {
      _workspace = workspace
      self.onError = onError
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        ScrollView(.horizontal) {
          HStack(spacing: theme.spacing) {
            ForEach(workspace.tabs) { tab in
              Button(tab.id) {
                do { try workspace.activate(tab.id) } catch { onError(error) }
              }
              .accessibilityValue(
                Text(
                  tab.dirty
                    ? t("editor.unsaved", defaultValue: "Unsaved")
                    : t("editor.saved", defaultValue: "Saved"))
              )
              .accessibilityIdentifier("editor.tab." + tab.id)
              .disabled(tab.id == workspace.active)
            }
          }
        }
        if let tab = workspace.current {
          TextEditor(
            text: Binding(
              get: { workspace.current?.document.source ?? "" },
              set: { value in
                do { try workspace.edit(TextDocument(value)) } catch { onError(error) }
              })
          )
          .id(tab.id)
          .autocorrectionDisabled()
          .font(theme.codeFont)
          .accessibilityLabel(Text(tab.id))
          .accessibilityIdentifier("editor.source")
        }
      }
    }
  }

  @available(macOS 15.0, iOS 18.0, *)
  public struct MoleculeRichTextEditor: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var source: String
    @State private var selection: TextSelection?
    private let onError: (Error) -> Void
    public init(source: Binding<String>, onError: @escaping (Error) -> Void) {
      _source = source
      self.onError = onError
    }
    private func apply(_ format: TextDocument.Format) {
      guard let selection, case .selection(let range) = selection.indices else { return }
      var document = TextDocument(source)
      let lower = source.distance(from: source.startIndex, to: range.lowerBound)
      let upper = source.distance(from: source.startIndex, to: range.upperBound)
      do {
        try document.select(lower..<upper)
        try document.format(format)
        self.selection = nil
        source = document.source
      } catch { onError(error) }
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          MoleculeButton(t("editor.bold", defaultValue: "Bold"), id: "editor.bold") { apply(.bold) }
          MoleculeButton(t("editor.italic", defaultValue: "Italic"), id: "editor.italic") {
            apply(.italic)
          }
          MoleculeButton(t("editor.code", defaultValue: "Code"), id: "editor.code") { apply(.code) }
        }
        TextEditor(text: $source, selection: $selection)
          .accessibilityLabel(Text(t("editor.text", defaultValue: "Text")))
          .accessibilityIdentifier("editor.text")
        MoleculeMarkdown(MarkdownDocument(source))
      }
    }
  }

  public struct MoleculeFileUpload: View {
    @State private var picking = false
    @State private var upload: Task<Void, Never>?
    private let queue: UploadQueue
    private let onComplete: (Data) -> Void
    private let onError: (Error) -> Void
    public init(
      queue: UploadQueue, onComplete: @escaping (Data) -> Void, onError: @escaping (Error) -> Void
    ) {
      self.queue = queue
      self.onComplete = onComplete
      self.onError = onError
    }
    private nonisolated static func read(_ url: URL) async throws -> Data {
      let scoped = url.startAccessingSecurityScopedResource()
      defer { if scoped { url.stopAccessingSecurityScopedResource() } }
      return try Data(contentsOf: url)
    }
    public var body: some View {
      Group {
        if let upload {
          ProgressView()
          MoleculeButton(t("fileUpload.cancel", defaultValue: "Cancel"), id: "upload.cancel") {
            upload.cancel()
          }
        } else {
          MoleculeButton(t("fileUpload.choose", defaultValue: "Choose file"), id: "upload.pick") {
            picking = true
          }
        }
      }
      .fileImporter(isPresented: $picking, allowedContentTypes: [.data]) { result in
        upload = Task { @MainActor in
          defer { upload = nil }
          do {
            let url = try result.get()
            let data = try await Self.read(url)
            try Task.checkCancellation()
            let type =
              UTType(filenameExtension: url.pathExtension)?.preferredMIMEType
              ?? "application/octet-stream"
            let id = try await queue.add(name: url.lastPathComponent, type: type, data: data)
            let response = try await queue.upload(id)
            onComplete(response)
          } catch { onError(error) }
        }
      }
      .onDisappear { upload?.cancel() }
    }
  }
#endif
