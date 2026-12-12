import Foundation
import MoleculeCore

public struct MailingAddress: Sendable, Equatable {
  public var line1, line2, city, state, postalCode, country: String?

  public init(
    line1: String? = nil, line2: String? = nil, city: String? = nil,
    state: String? = nil, postalCode: String? = nil, country: String? = nil
  ) {
    self.line1 = line1
    self.line2 = line2
    self.city = city
    self.state = state
    self.postalCode = postalCode
    self.country = country
  }

  public func formatted(inline: Bool = false) -> String {
    func join(_ parts: [String?], _ separator: String) -> String {
      parts.compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }.joined(separator: separator)
    }
    let locality = join([join([city, state], ", "), postalCode], " ")
    return join([line1, line2, locality, country], inline ? ", " : "\n")
  }
}

private func validAddress(_ value: String) -> Bool {
  value.range(of: #"^[^\s@?&#/]+@[^\s@?&#/]+\.[^\s@?&#/]+$"#, options: .regularExpression) != nil
}

private func webURL(_ url: URL?) -> URL? {
  guard let url, let scheme = url.scheme?.lowercased(), ["https", "http"].contains(scheme),
    url.host?.isEmpty == false, url.user == nil, url.password == nil
  else { return nil }
  return url
}

public struct ContactProfile: Sendable {
  public enum Layout: Sendable { case card, row, compact }

  public var name: String
  public var email, phone, role, company: String?
  public var address: MailingAddress?
  public var avatar: URL?

  public init(name: String, email: String? = nil, phone: String? = nil) {
    self.name = name
    self.email = email
    self.phone = phone
  }

  public var mailLink: URL? {
    guard let email, validAddress(email),
      let escaped = email.addingPercentEncoding(
        withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "@+._-")))
    else { return nil }
    return URL(string: "mailto:" + escaped)
  }

  public var callLink: URL? {
    guard let phone, phone.allSatisfy({ "0123456789+ ()-.".contains($0) }) else { return nil }
    let digits = phone.filter { $0.isNumber || $0 == "+" }
    guard digits.range(of: #"^\+?[0-9]+$"#, options: .regularExpression) != nil else { return nil }
    return URL(string: "tel:" + digits)
  }

  public func showsDetails(_ layout: Layout) -> Bool { layout != .compact }
}

public enum SubmissionStatus: Sendable, Equatable {
  case editing, submitting, submitted
  case failed(String)
}

public struct ContactDraft: Sendable {
  public struct Values: Sendable, Equatable {
    public let name, email, message: String
  }
  public var name = ""
  public var email = ""
  public var message = ""
  public private(set) var status = SubmissionStatus.editing
  public init() {}

  public var canSubmit: Bool {
    status != .submitting && validAddress(email)
      && !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  public mutating func begin() -> Values? {
    guard canSubmit else { return nil }
    status = .submitting
    return Values(name: name, email: email, message: message)
  }

  public mutating func finish(error: String? = nil) {
    guard status == .submitting else { return }
    if let error {
      status = .failed(error)
      return
    }
    self = ContactDraft()
    status = .submitted
  }
}

public struct NewsletterDraft: Sendable {
  public var email = ""
  public private(set) var status = SubmissionStatus.editing
  public init() {}
  public var canSubmit: Bool { status != .submitting && validAddress(email) }

  public mutating func begin() -> String? {
    guard canSubmit else { return nil }
    status = .submitting
    return email
  }

  public mutating func finish(error: String? = nil) {
    guard status == .submitting else { return }
    if let error {
      status = .failed(error)
      return
    }
    email = ""
    status = .submitted
  }
}

public struct AuthorProfile: Identifiable, Sendable {
  public enum Network: String, Sendable, CaseIterable {
    case twitter, github, linkedin, mastodon, website

    public func resolve(_ input: String) -> URL? {
      let value = input.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !value.isEmpty else { return nil }
      if let absolute = URL(string: value), absolute.scheme != nil { return webURL(absolute) }
      let handle = value.hasPrefix("@") ? String(value.dropFirst()) : value
      guard !handle.isEmpty else { return nil }
      let destination: String
      switch self {
      case .twitter: destination = "https://twitter.com/" + handle
      case .github: destination = "https://github.com/" + handle
      case .linkedin: destination = "https://www.linkedin.com/in/" + handle
      case .website: destination = "https://" + value.drop(while: { $0 == "/" })
      case .mastodon:
        let parts = handle.split(separator: "@", omittingEmptySubsequences: false)
        guard parts.count <= 2, !parts.contains(where: { $0.isEmpty }) else { return nil }
        let host = parts.count == 2 ? String(parts[1]) : "mastodon.social"
        guard host.allSatisfy({ $0.isLetter || $0.isNumber || ".-".contains($0) }) else {
          return nil
        }
        destination = "https://" + host + "/@" + parts[0]
      }
      return webURL(URL(string: destination))
    }
  }

  public let id: String
  public var name: String
  public var avatar, profile: URL?
  public var bio: String?
  public var socials: [Network: String] = [:]
  public init(id: String, name: String) {
    self.id = id
    self.name = name
  }

  public var links: [(network: Network, url: URL)] {
    Network.allCases.compactMap { network in
      guard let value = socials[network], let url = network.resolve(value) else { return nil }
      return (network, url)
    }
  }
}

public struct AvatarGroup: Sendable {
  public struct Person: Sendable {
    public let name: String
    public let image: URL?
    public let alt: String
    public var initials: String {
      let words = name.split(whereSeparator: { $0.isWhitespace })
      guard let first = words.first?.first else { return "" }
      var result = String(first)
      if words.count > 1, let last = words.last?.first { result.append(last) }
      return result.uppercased()
    }
    public init(_ name: String, image: URL? = nil, alt: String? = nil) {
      self.name = name
      self.image = webURL(image)
      self.alt = alt ?? name
    }
  }
  public let visible: [Person]
  public let overflow: Int
  public init(_ people: [Person], maximum: Int = 4) {
    visible = Array(people.prefix(max(0, maximum)))
    overflow = people.count - visible.count
  }
}

public enum PresenceStatus: String, Sendable, CaseIterable {
  case online, away, busy, offline
  public var token: String {
    switch self {
    case .online: "success"
    case .away: "warning"
    case .busy: "error"
    case .offline: "border"
    }
  }
  public var label: String {
    let status = t("presenceIndicator.status." + rawValue, defaultValue: rawValue)
    return t(
      "presenceIndicator.aria.presence", values: ["status": status],
      defaultValue: "Presence: {{status}}")
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeAddressDisplay<Leading: View, Actions: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let address: MailingAddress
    private let name, phone: String?
    private let inline: Bool
    private let leading: Leading
    private let actions: Actions

    public init(
      _ address: MailingAddress, name: String? = nil, phone: String? = nil,
      inline: Bool = false, @ViewBuilder leading: () -> Leading = { EmptyView() },
      @ViewBuilder actions: () -> Actions = { EmptyView() }
    ) {
      self.address = address
      self.name = name
      self.phone = phone
      self.inline = inline
      self.leading = leading()
      self.actions = actions()
    }

    public var body: some View {
      HStack(spacing: theme.spacing) {
        leading
        VStack(alignment: .leading, spacing: theme.spacing) {
          if let name { Text(name).font(theme.headingFont) }
          Text(address.formatted(inline: inline)).textSelection(.enabled)
          if let phone { Text(phone) }
        }
        actions
      }
    }
  }

  public struct MoleculePresenceIndicator: View {
    @Environment(\.moleculeTheme) private var theme
    private let status: PresenceStatus
    private let size: CGFloat?
    private let label: String?
    public init(_ status: PresenceStatus, size: CGFloat? = nil, label: String? = nil) {
      self.status = status
      self.size = size
      self.label = label
    }
    public var body: some View {
      let diameter = size ?? theme.spacing
      Circle().fill(theme.color(status.token))
        .frame(width: diameter, height: diameter)
        .overlay(
          Circle().stroke(
            theme.color("surface"), lineWidth: theme.spacingScale["xs"] ?? theme.spacing)
        )
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label ?? status.label)
    }
  }

  public struct MoleculeAvatarWithPresence<Content: View>: View {
    private let status: PresenceStatus?
    private let corner: Alignment
    private let size: CGFloat?
    private let content: Content
    public init(
      _ status: PresenceStatus?, corner: Alignment = .bottomTrailing, size: CGFloat? = nil,
      @ViewBuilder content: () -> Content
    ) {
      self.status = status
      self.corner = corner
      self.size = size
      self.content = content()
    }
    public var body: some View {
      content.overlay(alignment: corner) {
        if let status { MoleculePresenceIndicator(status, size: size) }
      }
    }
  }

  public enum AvatarSize: String, Sendable {
    case xs, sm, md, lg
    fileprivate func diameter(_ theme: MoleculeTheme) -> CGFloat {
      let token: String
      switch self {
      case .xs: token = "lg"
      case .sm: token = "xl"
      case .md: token = "xxl"
      case .lg: token = "xxxl"
      }
      return theme.spacingScale[token] ?? theme.spacing
    }
  }

  private struct ProfileImage: View {
    @Environment(\.moleculeTheme) private var theme
    let person: AvatarGroup.Person
    let size: AvatarSize
    var body: some View {
      let diameter = size.diameter(theme)
      AsyncImage(url: person.image) { phase in
        if let image = phase.image {
          image.resizable().scaledToFill()
        } else {
          Text(person.initials).foregroundStyle(theme.color("text"))
        }
      }
      .frame(width: diameter, height: diameter)
      .background(theme.color("surfaceSecondary"))
      .clipShape(Circle())
      .overlay(
        Circle().stroke(
          theme.color("surface"), lineWidth: theme.spacingScale["xs"] ?? theme.spacing)
      )
      .accessibilityElement(children: .ignore).accessibilityLabel(person.alt)
    }
  }

  public struct MoleculeAvatarStack: View {
    @Environment(\.moleculeTheme) private var theme
    private let group: AvatarGroup
    private let size: AvatarSize
    public init(_ group: AvatarGroup, size: AvatarSize = .sm) {
      self.group = group
      self.size = size
    }

    public var body: some View {
      let diameter = size.diameter(theme)
      HStack(spacing: -theme.spacing) {
        ForEach(group.visible.indices, id: \.self) { index in
          ProfileImage(person: group.visible[index], size: size)
        }
        if group.overflow > 0 {
          Text(t("avatarStack.overflowPrefix", defaultValue: "+") + String(group.overflow))
            .frame(minWidth: diameter, minHeight: diameter)
            .background(theme.color("surface"), in: Capsule())
            .accessibilityLabel(
              t(
                "avatarStack.more", values: ["count": String(group.overflow)],
                defaultValue: "+{{count}} more"))
        }
      }
    }
  }

  public struct MoleculeUserChip<Trailing: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let person: AvatarGroup.Person
    private let size: AvatarSize
    private let profile: URL?
    private let subtitle: String?
    private let trailing: Trailing
    public init(
      _ person: AvatarGroup.Person, profile: URL? = nil, subtitle: String? = nil,
      size: AvatarSize = .sm,
      @ViewBuilder trailing: () -> Trailing = { EmptyView() }
    ) {
      self.person = person
      self.profile = webURL(profile)
      self.subtitle = subtitle
      self.size = size
      self.trailing = trailing()
    }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        ProfileImage(person: person, size: size).accessibilityHidden(profile != nil)
        VStack(alignment: .leading, spacing: theme.spacing) {
          if let profile {
            Link(person.name, destination: profile).accessibilityIdentifier("user-chip-profile")
          } else {
            Text(person.name)
          }
          if let subtitle { Text(subtitle) }
        }
        trailing
      }
    }
  }

  public struct MoleculeContactDisplay<Actions: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let profile: ContactProfile
    private let layout: ContactProfile.Layout
    private let open: (() -> Void)?
    private let actions: Actions

    public init(
      _ profile: ContactProfile, layout: ContactProfile.Layout = .card, open: (() -> Void)? = nil,
      @ViewBuilder actions: () -> Actions = { EmptyView() }
    ) {
      self.profile = profile
      self.layout = layout
      self.open = open
      self.actions = actions()
    }

    private var identity: some View {
      MoleculeUserChip(
        .init(profile.name, image: profile.avatar),
        subtitle: profile.role, size: layout == .compact ? .sm : .md)
    }

    public var body: some View {
      let arrangement =
        layout == .card
        ? AnyLayout(VStackLayout(alignment: .leading, spacing: theme.spacing))
        : AnyLayout(HStackLayout(spacing: theme.spacing))
      arrangement {
        if let open {
          Button(action: open) { identity }.accessibilityLabel(profile.name)
            .accessibilityIdentifier("contact-display-open")
        } else {
          identity
        }
        VStack(alignment: .leading, spacing: theme.spacing) {
          if let company = profile.company { Text(company) }
          if profile.showsDetails(layout) {
            if let email = profile.email {
              if let url = profile.mailLink { Link(email, destination: url) } else { Text(email) }
            }
            if let phone = profile.phone {
              if let url = profile.callLink { Link(phone, destination: url) } else { Text(phone) }
            }
            if let address = profile.address { MoleculeAddressDisplay(address) }
          }
        }
        actions
      }
    }
  }

  public struct MoleculeAuthorBioCard: View {
    @Environment(\.moleculeTheme) private var theme
    private let author: AuthorProfile
    private let compact: Bool
    private let following: Bool
    private let onFollow: ((Bool) -> Void)?
    public init(
      _ author: AuthorProfile, compact: Bool = true, following: Bool = false,
      onFollow: ((Bool) -> Void)? = nil
    ) {
      self.author = author
      self.compact = compact
      self.following = following
      self.onFollow = onFollow
    }
    private func networkLabel(_ network: AuthorProfile.Network) -> String {
      let fallback: String
      switch network {
      case .github: fallback = "{{name}} on GitHub"
      case .linkedin: fallback = "{{name}} on LinkedIn"
      case .mastodon: fallback = "{{name}} on Mastodon"
      case .twitter: fallback = "{{name}} on Twitter"
      case .website: fallback = "{{name}}’s website"
      }
      return t(
        "authorBioCard.social." + network.rawValue, values: ["name": author.name],
        defaultValue: fallback)
    }
    public var body: some View {
      let arrangement =
        compact
        ? AnyLayout(HStackLayout(spacing: theme.spacing))
        : AnyLayout(VStackLayout(alignment: .leading, spacing: theme.spacing))
      arrangement {
        VStack(alignment: .leading, spacing: theme.spacing) {
          MoleculeUserChip(
            .init(author.name, image: author.avatar), profile: author.profile,
            subtitle: author.bio, size: compact ? .sm : .lg)
          ForEach(AuthorProfile.Network.allCases, id: \.self) { network in
            if let value = author.socials[network], let url = network.resolve(value) {
              Link(networkLabel(network), destination: url)
            }
          }
        }
        if let onFollow {
          MoleculeButton(
            following
              ? t("authorBioCard.following", defaultValue: "Following")
              : t("authorBioCard.follow", defaultValue: "Follow"),
            id: "author-bio-card-follow", variant: following ? .outline : .solid
          ) { onFollow(!following) }
          .accessibilityAddTraits(following ? .isSelected : [])
        }
      }
      .accessibilityIdentifier("author-bio-card-" + author.id)
    }
  }

  public struct MoleculeContactForm<Extra: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var draft = ContactDraft()
    private let title, description, submitLabel, success: String?
    private let extra: Extra
    private let send: @MainActor (ContactDraft.Values) async throws -> Void
    public init(
      title: String? = nil, description: String? = nil, submitLabel: String? = nil,
      success: String? = nil,
      @ViewBuilder extraFields: () -> Extra = { EmptyView() },
      onSubmit: @escaping @MainActor (ContactDraft.Values) async throws -> Void
    ) {
      self.title = title
      self.description = description
      self.submitLabel = submitLabel
      self.success = success
      extra = extraFields()
      send = onSubmit
    }

    private func submit() {
      guard let values = draft.begin() else { return }
      Task { @MainActor in
        do {
          try await send(values)
          draft.finish()
        } catch { draft.finish(error: error.localizedDescription) }
      }
    }

    public var body: some View {
      if draft.status == .submitted, let success {
        Text(success).accessibilityIdentifier("contact-form-success")
      } else {
        VStack(alignment: .leading, spacing: theme.spacing) {
          if let title { Text(title).font(theme.headingFont).accessibilityAddTraits(.isHeader) }
          if let description { Text(description) }
          MoleculeInput(
            t("contactForm.label.name", defaultValue: "Name"), id: "contact-name", text: $draft.name
          )
          MoleculeInput(
            t("contactForm.label.email", defaultValue: "Email"), id: "contact-email",
            text: $draft.email, kind: .email)
          extra
          TextField(
            t("contactForm.message", defaultValue: "How can we help?"), text: $draft.message,
            axis: .vertical
          )
          .accessibilityLabel(t("contactForm.label.message", defaultValue: "Message"))
          if case .failed(let error) = draft.status {
            Text(error).foregroundStyle(theme.color("error"))
          }
          MoleculeButton(
            draft.status == .submitting
              ? t("contactForm.sending", defaultValue: "Sending…")
              : (submitLabel ?? t("contactForm.send", defaultValue: "Send message")),
            id: "contact-send", busy: draft.status == .submitting, action: submit
          )
          .disabled(!draft.canSubmit)
        }
        .disabled(draft.status == .submitting)
      }
    }
  }

  public struct MoleculeNewsletterSignup: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var draft = NewsletterDraft()
    private let title, description, placeholder, buttonLabel, success: String?
    private let inline: Bool
    private let subscribe: @MainActor (String) async throws -> Void

    public init(
      title: String? = nil, description: String? = nil, placeholder: String? = nil,
      buttonLabel: String? = nil, success: String? = nil, inline: Bool = true,
      onSubscribe: @escaping @MainActor (String) async throws -> Void
    ) {
      self.title = title
      self.description = description
      self.placeholder = placeholder
      self.buttonLabel = buttonLabel
      self.success = success
      self.inline = inline
      subscribe = onSubscribe
    }

    private func submit() {
      guard let email = draft.begin() else { return }
      Task { @MainActor in
        do {
          try await subscribe(email)
          draft.finish()
        } catch { draft.finish(error: error.localizedDescription) }
      }
    }

    public var body: some View {
      let arrangement =
        inline
        ? AnyLayout(HStackLayout(spacing: theme.spacing))
        : AnyLayout(VStackLayout(alignment: .leading, spacing: theme.spacing))
      if draft.status == .submitted, let success {
        Text(success).accessibilityIdentifier("newsletter-success")
      } else {
        VStack(alignment: .leading, spacing: theme.spacing) {
          if let title { Text(title).font(theme.headingFont).accessibilityAddTraits(.isHeader) }
          if let description { Text(description) }
          arrangement {
            MoleculeInput(
              placeholder ?? t("newsletter.placeholder", defaultValue: "Your email"),
              id: "newsletter-email", text: $draft.email, kind: .email
            )
            .accessibilityLabel(t("newsletter.label.email", defaultValue: "Email"))
            MoleculeButton(
              draft.status == .submitting
                ? t("newsletter.subscribing", defaultValue: "Subscribing…")
                : (buttonLabel ?? t("newsletter.subscribe", defaultValue: "Subscribe")),
              id: "newsletter-subscribe", busy: draft.status == .submitting, action: submit
            )
            .disabled(!draft.canSubmit)
          }
          if case .failed(let error) = draft.status {
            Text(error).foregroundStyle(theme.color("error"))
          }
        }
        .disabled(draft.status == .submitting)
      }
    }
  }
#endif
