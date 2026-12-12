import Foundation
import MoleculeCore

private func activityText(
  _ key: String, _ fallback: String, values: [String: String] = [:], _ language: Translations?
) -> String {
  language?.t(key, values: values, defaultValue: fallback)
    ?? t(key, values: values, defaultValue: fallback)
}

public struct ActivityStream: Sendable {
  public struct Item: Identifiable, Sendable, Equatable {
    public enum Graphic: Sendable, Equatable {
      case symbol(String)
      case avatar(URL)
    }
    public let id: String
    public var actor, verb, timestamp: String
    public var target, body, icon: String?
    public var avatar: URL?
    public init(
      id: String, actor: String, verb: String, timestamp: String, target: String? = nil,
      body: String? = nil, icon: String? = nil, avatar: URL? = nil
    ) {
      self.id = id
      self.actor = actor
      self.verb = verb
      self.timestamp = timestamp
      self.target = target
      self.body = body
      self.icon = icon
      self.avatar = avatar
    }
    public var graphic: Graphic? { icon.map(Graphic.symbol) ?? avatar.map(Graphic.avatar) }
    public var summary: String { [actor, verb, target].compactMap { $0 }.joined(separator: " ") }
  }
  public var items: [Item]
  public var heading: String?
  public init(_ items: [Item], heading: String? = nil) {
    self.items = items
    self.heading = heading
  }
  public func showList(hasEmptyState: Bool) -> Bool { !items.isEmpty || !hasEmptyState }
}

public struct EventTimeline: Sendable {
  public struct Tone: Sendable, Equatable {
    public var icon, dotToken, iconToken: String
    public init(
      icon: String = "calendar", dotToken: String = "surfaceSecondary",
      iconToken: String = "primary"
    ) {
      self.icon = icon
      self.dotToken = dotToken
      self.iconToken = iconToken
    }
  }
  public struct Entry: Identifiable, Sendable, Equatable {
    public let id: String
    public var kind, title: String
    public var detail, occurredAt, meta, footer: String?
    public var destination: URL?
    public init(
      id: String, kind: String, title: String, detail: String? = nil, occurredAt: String? = nil,
      meta: String? = nil, footer: String? = nil, destination: URL? = nil
    ) {
      self.id = id
      self.kind = kind
      self.title = title
      self.detail = detail
      self.occurredAt = occurredAt
      self.meta = meta
      self.footer = footer
      self.destination = destination
    }
  }
  public var events: [Entry]
  public var tones: [String: Tone]
  public var fallback: Tone
  public init(_ events: [Entry], tones: [String: Tone] = [:], fallback: Tone = .init()) {
    self.events = events
    self.tones = tones
    self.fallback = fallback
  }
  public func tone(for event: Entry) -> Tone { tones[event.kind] ?? fallback }
  public func connectsAfter(_ event: Entry) -> Bool {
    guard let i = events.firstIndex(where: { $0.id == event.id }) else { return false }
    return i + 1 < events.count
  }
}

public struct AuditEntry: Sendable, Identifiable {
  public enum Delta: Sendable, Equatable {
    case removed(String)
    case added(String)
    case changed(String, String)
  }
  public let id: String
  public var actor, action, timestamp: String
  public var target, oldValue, newValue, environment, traceID: String?
  public init(
    id: String, actor: String, action: String, timestamp: String, target: String? = nil,
    oldValue: String? = nil, newValue: String? = nil, environment: String? = nil,
    traceID: String? = nil
  ) {
    self.id = id
    self.actor = actor
    self.action = action
    self.timestamp = timestamp
    self.target = target
    self.oldValue = oldValue
    self.newValue = newValue
    self.environment = environment
    self.traceID = traceID
  }
  public var summary: String {
    [actor, action, target, "·", timestamp, environment.map { "[\($0)]" }].compactMap { $0 }.joined(
      separator: " ")
  }
  public var delta: Delta? {
    switch (oldValue, newValue) {
    case (let old?, let new?): .changed(old, new)
    case (let old?, nil): .removed(old)
    case (nil, let new?): .added(new)
    case (nil, nil): nil
    }
  }
}

public struct MailSummary: Sendable {
  public var sender, subject: String
  public var avatar: URL?
  public var preview, timestamp: String?
  public var unread, starred, hasAttachment: Bool
  public init(
    sender: String, subject: String, avatar: URL? = nil, preview: String? = nil,
    timestamp: String? = nil, unread: Bool = false, starred: Bool = false,
    hasAttachment: Bool = false
  ) {
    self.sender = sender
    self.subject = subject
    self.avatar = avatar
    self.preview = preview
    self.timestamp = timestamp
    self.unread = unread
    self.starred = starred
    self.hasAttachment = hasAttachment
  }
  public var openLabel: String { sender + " " + subject }
  public func starLabel(_ language: Translations? = nil) -> String {
    starred
      ? activityText("inboxRow.unstar", "Unstar", language)
      : activityText("inboxRow.star", "Star", language)
  }
  public func attachmentLabel(_ language: Translations? = nil) -> String? {
    hasAttachment ? activityText("inboxRow.hasAttachment", "Has attachment", language) : nil
  }
}

public struct ChatMessage: Identifiable, Sendable {
  public struct Author: Identifiable, Sendable {
    public let id: String
    public var name: String
    public var avatar: URL?
    public init(id: String, name: String, avatar: URL? = nil) {
      self.id = id
      self.name = name
      self.avatar = avatar
    }
  }
  public struct Attachment: Identifiable, Sendable {
    public let id: String
    public var name: String
    public var icon, size: String?
    public init(id: String, name: String, icon: String? = nil, size: String? = nil) {
      self.id = id
      self.name = name
      self.icon = icon
      self.size = size
    }
  }
  public struct Replies: Sendable {
    public var count: Int
    public var lastReplyAt: String?
    public init(_ count: Int, lastReplyAt: String? = nil) {
      self.count = count
      self.lastReplyAt = lastReplyAt
    }
    /// Integer cardinal rules for the synced message-bubble locales.
    private func category(_ language: String) -> String {
      let n = count.magnitude
      let last = n % 10
      let pair = n % 100
      switch language {
      case "ar":
        switch n {
        case 0: return "zero"
        case 1: return "one"
        case 2: return "two"
        default:
          return (3...10).contains(pair) ? "few" : (11...99).contains(pair) ? "many" : "other"
        }
      case "cy": return [0: "zero", 1: "one", 2: "two", 3: "few", 6: "many"][n] ?? "other"
      case "bs", "hr", "sr", "be", "ru", "uk", "pl":
        if language == "pl" ? n == 1 : last == 1 && pair != 11 { return "one" }
        if (2...4).contains(last) && !(12...14).contains(pair) { return "few" }
        return ["bs", "hr", "sr"].contains(language) ? "other" : "many"
      case "sk", "cs": return n == 1 ? "one" : (2...4).contains(n) ? "few" : "other"
      case "lt":
        if (11...19).contains(pair) || last == 0 { return "other" }
        return last == 1 ? "one" : "few"
      case "lv":
        if last == 0 || (11...19).contains(pair) { return "zero" }
        return last == 1 ? "one" : "other"
      case "sl": return [1: "one", 2: "two", 3: "few", 4: "few"][pair] ?? "other"
      case "he": return n == 1 ? "one" : n == 2 ? "two" : "other"
      case "ro": return n == 1 ? "one" : n == 0 || (1...19).contains(pair) ? "few" : "other"
      case "ga":
        return n == 1
          ? "one"
          : n == 2 ? "two" : (3...6).contains(n) ? "few" : (7...10).contains(n) ? "many" : "other"
      case "mt":
        return n == 1
          ? "one"
          : n == 2
            ? "two"
            : n == 0 || (3...10).contains(pair)
              ? "few" : (11...19).contains(pair) ? "many" : "other"
      case "ca", "es", "fr", "it", "pt":
        if n == 0 && ["fr", "pt"].contains(language) { return "one" }
        if n > 0 && n % 1_000_000 == 0 { return "many" }
      case "is", "mk": return last == 1 && pair != 11 ? "one" : "other"
      case "fil": return [4, 6, 9].contains(last) ? "other" : "one"
      case "am", "bn", "fa", "gu", "hi", "hy", "kn", "pa", "si", "zu":
        return n <= 1 ? "one" : "other"
      case "id", "ig", "ja", "km", "ko", "lo", "ms", "my", "th", "vi", "yo", "zh": return "other"
      default: break
      }
      return n == 1 ? "one" : "other"
    }
    public func label(_ language: Translations? = nil) -> String {
      let locale = language?.locale ?? Locale.current
      let suffix = category(locale.language.languageCode?.identifier ?? "en")
      return activityText(
        "thread.replies_" + suffix, count == 1 ? "{{count}} reply" : "{{count}} replies",
        values: ["count": String(count)], language)
    }
  }
  public struct Draft: Sendable {
    public var text: String
    public var disabled, submitOnEnter: Bool
    public init(_ text: String = "", disabled: Bool = false, submitOnEnter: Bool = true) {
      self.text = text
      self.disabled = disabled
      self.submitOnEnter = submitOnEnter
    }
    public var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    public var canSend: Bool { !disabled && !trimmed.isEmpty }
    public mutating func submit() -> String? {
      guard canSend else { return nil }
      let value = trimmed
      text = ""
      return value
    }
    public mutating func enter(command: Bool, control: Bool) -> String? {
      guard submitOnEnter, command || control else { return nil }
      return submit()
    }
  }
  public let id: String
  public var author: Author
  public var body, timestamp: String
  public var attachments: [Attachment]
  public var reactions: [ReactionList.Reaction]
  public var thread: Replies?
  public init(
    id: String, author: Author, body: String, timestamp: String, attachments: [Attachment] = [],
    reactions: [ReactionList.Reaction] = [], thread: Replies? = nil
  ) {
    self.id = id
    self.author = author
    self.body = body
    self.timestamp = timestamp
    self.attachments = attachments
    self.reactions = reactions
    self.thread = thread
  }
  public func isMine(_ userID: String?) -> Bool { author.id == userID }
}

public struct ConversationSummary: Sendable {
  public enum Presence: String, Sendable {
    case online, away, offline
    public var token: String {
      switch self {
      case .online: "success"
      case .away: "warning"
      case .offline: "textSecondary"
      }
    }
  }
  public var name, preview, timestamp: String
  public var unread: Int
  public var presence: Presence?
  public var active: Bool
  public var channelIcon, initials, unreadLabel: String?
  public var destination: URL?
  public init(
    name: String, preview: String, timestamp: String, unread: Int = 0, presence: Presence? = nil,
    active: Bool = false, channelIcon: String? = nil, initials: String? = nil,
    unreadLabel: String? = nil, destination: URL? = nil
  ) {
    self.name = name
    self.preview = preview
    self.timestamp = timestamp
    self.unread = unread
    self.presence = presence
    self.active = active
    self.channelIcon = channelIcon
    self.initials = initials
    self.unreadLabel = unreadLabel
    self.destination = destination
  }
  public static func initials(for name: String) -> String {
    String(name.split(separator: " ").prefix(2).compactMap(\.first)).uppercased()
  }
  public var initialsLabel: String { initials ?? Self.initials(for: name) }
  public var badge: String? {
    guard unread > 0 else { return nil }
    return unreadLabel
      ?? t(
        "messagePreview.unread", values: ["count": String(unread)], defaultValue: "{{count}} unread"
      )
  }
}

public struct TypingPulse: Sendable {
  public var visible: Bool
  public var dotSize: Double?
  public var durationMS: Double
  public var accessibilityLabel: String?
  public init(
    visible: Bool = true, dotSize: Double? = nil, durationMS: Double = 1200,
    accessibilityLabel: String? = nil
  ) {
    self.visible = visible
    self.dotSize = dotSize
    self.durationMS = durationMS
    self.accessibilityLabel = accessibilityLabel
  }
  public func label(_ language: Translations? = nil) -> String {
    accessibilityLabel ?? activityText("typingIndicator.aria.label", "Typing…", language)
  }
  public func scales(at elapsed: TimeInterval, reducedMotion: Bool) -> [Double] {
    guard visible else { return [] }
    guard !reducedMotion, durationMS >= 1, durationMS.isFinite, elapsed.isFinite else {
      return [1, 1, 1]
    }
    let phase = elapsed.truncatingRemainder(dividingBy: durationMS / 1000) / (durationMS / 1000)
    return (0..<3).map { index in
      let position = (phase - Double(index) / 3) * 2 * Double.pi
      return 0.75 + 0.25 * cos(position)
    }
  }
}

public struct NotificationStream: Sendable {
  public struct Item: Identifiable, Sendable {
    public let id: String
    public var icon, title, body, createdAt: String
    public var destination: URL?
    public var unread: Bool
    public init(
      id: String, icon: String, title: String, body: String, createdAt: String,
      destination: URL? = nil, unread: Bool = false
    ) {
      self.id = id
      self.icon = icon
      self.title = title
      self.body = body
      self.createdAt = createdAt
      self.destination = destination
      self.unread = unread
    }
    public func relative(to now: Date = Date()) -> String {
      let iso = ISO8601DateFormatter()
      iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
      guard let date = iso.date(from: createdAt) ?? ISO8601DateFormatter().date(from: createdAt)
      else { return "" }
      let seconds = now.timeIntervalSince(date)
      guard seconds.isFinite, seconds < Double(Int.max) else { return "" }
      let minutes = Int(max(0, seconds)) / 60
      if minutes < 60 {
        return t(
          "notificationFeed.minutes", values: ["count": String(minutes)], defaultValue: "{{count}}m"
        )
      }
      let hours = minutes / 60
      if hours < 24 {
        return t(
          "notificationFeed.hours", values: ["count": String(hours)], defaultValue: "{{count}}h")
      }
      return t(
        "notificationFeed.days", values: ["count": String(hours / 24)], defaultValue: "{{count}}d")
    }
  }
  public var items: [Item]
  public init(_ items: [Item]) { self.items = items }
  public var unread: Int { items.filter(\.unread).count }
}

public struct DiscussionThread: Sendable {
  public var title: String
  public var excerpt, author, createdAt: String?
  public var voteScore, replyCount, viewCount: Int?
  public var pinned, locked: Bool
  public init(
    title: String, excerpt: String? = nil, author: String? = nil, createdAt: String? = nil,
    voteScore: Int? = nil, replyCount: Int? = nil, viewCount: Int? = nil, pinned: Bool = false,
    locked: Bool = false
  ) {
    self.title = title
    self.excerpt = excerpt
    self.author = author
    self.createdAt = createdAt
    self.voteScore = voteScore
    self.replyCount = replyCount
    self.viewCount = viewCount
    self.pinned = pinned
    self.locked = locked
  }
  public func metadata(_ language: Translations? = nil) -> [String] {
    let replies = replyCount.map {
      activityText(
        "forumThreadRow.label.replies", "{{count}} replies", values: ["count": String($0)], language
      )
    }
    let views = viewCount.map {
      activityText(
        "forumThreadRow.label.views", "{{count}} views", values: ["count": String($0)], language)
    }
    return [author, createdAt, replies, views].compactMap { $0 }
  }
  public func score(hasControls: Bool, _ language: Translations? = nil) -> String? {
    guard let voteScore, !hasControls else { return nil }
    return String(voteScore) + " " + activityText("forumThreadRow.label.votes", "votes", language)
  }
  public func markers(_ language: Translations? = nil) -> [String: String] {
    var labels = [String: String]()
    if pinned {
      labels["pin.fill"] = activityText("forumThreadRow.aria.pinned", "Pinned", language)
    }
    if locked {
      labels["lock.fill"] = activityText("forumThreadRow.aria.locked", "Locked", language)
    }
    return labels
  }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI

  private struct ActivityAvatar: View {
    @Environment(\.moleculeTheme) private var theme
    let name: String
    let url: URL?
    var body: some View {
      let size = theme.spacingScale["xl"] ?? theme.spacing * 4
      AsyncImage(url: url) { image in
        image.resizable().scaledToFill()
      } placeholder: {
        Text(ConversationSummary.initials(for: name)).font(theme.captionFont)
      }
      .frame(width: size, height: size)
      .background(theme.color("surfaceSecondary"))
      .clipShape(Circle())
      .accessibilityLabel(Text(name))
    }
  }

  public struct MoleculeActivityFeedItem: View {
    @Environment(\.moleculeTheme) private var theme
    private let item: ActivityStream.Item
    public init(_ item: ActivityStream.Item) { self.item = item }
    public var body: some View {
      HStack(alignment: .top, spacing: theme.spacing) {
        switch item.graphic {
        case .symbol(let icon): Image(systemName: icon).accessibilityHidden(true)
        case .avatar(let url): ActivityAvatar(name: item.actor, url: url).accessibilityHidden(true)
        case nil: EmptyView()
        }
        VStack(alignment: .leading, spacing: theme.spacing) {
          Text(item.summary)
          Text(item.timestamp).font(theme.captionFont).foregroundStyle(theme.color("textSecondary"))
          if let body = item.body { Text(body) }
        }
      }
      .accessibilityElement(children: .combine)
      .accessibilityIdentifier("activity-feed-item." + item.id)
    }
  }

  public struct MoleculeActivityFeed: View {
    @Environment(\.moleculeTheme) private var theme
    private let stream: ActivityStream
    private let emptyState, footer: AnyView?
    public init(_ stream: ActivityStream, emptyState: AnyView? = nil, footer: AnyView? = nil) {
      self.stream = stream
      self.emptyState = emptyState
      self.footer = footer
    }
    public var body: some View {
      if stream.showList(hasEmptyState: emptyState != nil) {
        LazyVStack(alignment: .leading, spacing: theme.spacing) {
          if let heading = stream.heading {
            Text(heading).font(theme.headingFont).accessibilityAddTraits(.isHeader)
          }
          ForEach(stream.items) { item in MoleculeActivityFeedItem(item) }
          footer
        }
      } else {
        emptyState
      }
    }
  }

  public struct MoleculeActivityTimeline: View {
    @Environment(\.moleculeTheme) private var theme
    private let timeline: EventTimeline
    private let header, footer: AnyView?
    private let wrapper: ((EventTimeline.Entry, AnyView) -> AnyView)?
    public init(
      _ timeline: EventTimeline, header: AnyView? = nil, footer: AnyView? = nil,
      rowWrapper: ((EventTimeline.Entry, AnyView) -> AnyView)? = nil
    ) {
      self.timeline = timeline
      self.header = header
      self.footer = footer
      wrapper = rowWrapper
    }
    private func row(_ event: EventTimeline.Entry) -> some View {
      let tone = timeline.tone(for: event)
      return HStack(alignment: .top, spacing: theme.spacing) {
        VStack(spacing: theme.spacing) {
          Image(systemName: tone.icon)
            .foregroundStyle(theme.color(tone.iconToken))
            .padding(theme.spacing)
            .background(theme.color(tone.dotToken), in: Circle())
            .accessibilityHidden(true)
          if timeline.connectsAfter(event) {
            Rectangle().fill(theme.color("border")).frame(
              width: theme.spacingScale["xs"] ?? theme.spacing)
          }
        }
        VStack(alignment: .leading, spacing: theme.spacing) {
          Text(event.title).font(theme.headingFont)
          if let meta = event.meta ?? event.occurredAt {
            Text(meta).font(theme.captionFont).foregroundStyle(theme.color("textSecondary"))
          }
          if let detail = event.detail {
            Text(detail).foregroundStyle(theme.color("textSecondary"))
          }
          if let footer = event.footer { Text(footer) }
        }
      }
      .accessibilityIdentifier("activity-timeline." + event.id)
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        header
        ForEach(timeline.events) { event in
          if let wrapper {
            wrapper(event, AnyView(row(event)))
          } else if let url = event.destination {
            Link(destination: url) { row(event) }
          } else {
            row(event)
          }
        }
        footer
      }
      .padding(theme.spacing)
      .background(theme.color("surface"), in: RoundedRectangle(cornerRadius: theme.radius))
    }
  }

  public struct MoleculeAuditLogRow: View {
    @Environment(\.moleculeTheme) private var theme
    private let entry: AuditEntry
    private let open: (() -> Void)?
    public init(_ entry: AuditEntry, onOpen: (() -> Void)? = nil) {
      self.entry = entry
      open = onOpen
    }
    private var content: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(entry.summary)
        switch entry.delta {
        case .added(let value): Text(value)
        case .removed(let value): Text(value).strikethrough()
        case .changed(let old, let new):
          HStack(spacing: theme.spacing) {
            Text(old).strikethrough()
            Image(systemName: "arrow.right").accessibilityHidden(true)
            Text(new)
          }
        case nil: EmptyView()
        }
        if let trace = entry.traceID { Text(trace).font(theme.codeFont) }
      }
    }
    public var body: some View {
      Group {
        if let open { Button(action: open) { content } } else { content }
      }.accessibilityIdentifier("audit-log-row")
    }
  }

  public struct MoleculeInboxRow: View {
    @Environment(\.moleculeTheme) private var theme
    private let mail: MailSummary
    private let labels, selection: AnyView?
    private let open, star: (() -> Void)?
    public init(
      _ mail: MailSummary, labels: AnyView? = nil, selection: AnyView? = nil,
      onOpen: (() -> Void)? = nil, onToggleStar: (() -> Void)? = nil
    ) {
      self.mail = mail
      self.labels = labels
      self.selection = selection
      open = onOpen
      star = onToggleStar
    }
    private var content: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(mail.sender)
        Text(mail.subject)
        if let preview = mail.preview {
          Text(preview).lineLimit(1).foregroundStyle(theme.color("textSecondary"))
        }
      }.font(mail.unread ? theme.headingFont : theme.bodyFont)
    }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        selection
        if let star {
          Button(action: star) {
            Image(systemName: mail.starred ? "star.fill" : "star")
              .foregroundStyle(theme.color(mail.starred ? "warning" : "textSecondary"))
          }
          .accessibilityIdentifier("inbox-row-star")
          .accessibilityLabel(Text(mail.starLabel()))
          .accessibilityAddTraits(mail.starred ? .isSelected : [])
        }
        ActivityAvatar(name: mail.sender, url: mail.avatar)
        if let open {
          Button(action: open) { content }.accessibilityLabel(Text(mail.openLabel))
            .accessibilityIdentifier("inbox-row-open")
        } else {
          content
        }
        labels
        if let attachment = mail.attachmentLabel() {
          Image(systemName: "paperclip").accessibilityLabel(Text(attachment))
        }
        if mail.unread {
          Image(systemName: "circle.fill").foregroundStyle(theme.color("primary"))
            .accessibilityLabel(Text(t("inboxRow.unread", defaultValue: "Unread")))
        }
        if let timestamp = mail.timestamp { Text(timestamp).font(theme.captionFont) }
      }
      .buttonStyle(.borderless)
    }
  }

  public struct MoleculeMessageAttachments: View {
    @Environment(\.moleculeTheme) private var theme
    private let files: [ChatMessage.Attachment]
    private let action: ((ChatMessage.Attachment) -> AnyView)?
    public init(
      _ files: [ChatMessage.Attachment], action: ((ChatMessage.Attachment) -> AnyView)? = nil
    ) {
      self.files = files
      self.action = action
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        ForEach(files) { file in
          HStack(spacing: theme.spacing) {
            if let icon = file.icon { Image(systemName: icon).accessibilityHidden(true) }
            Text(file.name)
            if let size = file.size { Text(size).font(theme.captionFont) }
            action?(file)
          }
        }
      }
    }
  }

  public struct MoleculeMessageReactions: View {
    @Environment(\.moleculeTheme) private var theme
    private let reactions: [ReactionList.Reaction]
    private let toggle: ((String) -> Void)?
    private let add: (() -> Void)?
    public init(
      _ reactions: [ReactionList.Reaction], onToggle: ((String) -> Void)? = nil,
      onAdd: (() -> Void)? = nil
    ) {
      self.reactions = reactions
      toggle = onToggle
      add = onAdd
    }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        ForEach(reactions) { item in
          Button(item.emoji + " " + item.count.formatted()) { toggle?(item.emoji) }
            .accessibilityIdentifier("message-reaction." + item.emoji)
            .accessibilityAddTraits(item.reactedByMe ? .isSelected : [])
            .tint(theme.color(item.reactedByMe ? "primary" : "text"))
            .disabled(toggle == nil)
        }
        if let add {
          Button(action: add) { Image(systemName: "plus") }
            .accessibilityLabel(Text(t("reactions.add", defaultValue: "Add reaction")))
            .accessibilityIdentifier("message-reaction.add")
        }
      }
    }
  }

  public struct MoleculeThreadIndicator: View {
    @Environment(\.moleculeTheme) private var theme
    private let thread: ChatMessage.Replies
    private let open: (() -> Void)?
    public init(_ thread: ChatMessage.Replies, onOpen: (() -> Void)? = nil) {
      self.thread = thread
      open = onOpen
    }
    public var body: some View {
      Button {
        open?()
      } label: {
        HStack(spacing: theme.spacing) {
          Text(thread.label())
          if let time = thread.lastReplyAt { Text(time) }
        }
      }.disabled(open == nil).accessibilityIdentifier("message-thread.open")
    }
  }

  public struct MoleculeMessageBubble: View {
    @Environment(\.moleculeTheme) private var theme
    private let message: ChatMessage
    private let mine, showMeta: Bool
    private let attachment: ((ChatMessage.Attachment) -> AnyView)?
    private let reaction: ((String) -> Void)?
    private let thread, add: (() -> Void)?
    public init(
      _ message: ChatMessage, isSelf: Bool = false, showMeta: Bool = true,
      attachmentAction: ((ChatMessage.Attachment) -> AnyView)? = nil,
      onReaction: ((String) -> Void)? = nil, onAddReaction: (() -> Void)? = nil,
      onThread: (() -> Void)? = nil
    ) {
      self.message = message
      mine = isSelf
      self.showMeta = showMeta
      attachment = attachmentAction
      reaction = onReaction
      add = onAddReaction
      thread = onThread
    }
    private var avatar: some View {
      ActivityAvatar(name: message.author.name, url: message.author.avatar)
    }
    public var body: some View {
      HStack(alignment: .top, spacing: theme.spacing) {
        if !mine { avatar } else { Spacer() }
        VStack(alignment: mine ? .trailing : .leading, spacing: theme.spacing) {
          if showMeta {
            HStack(spacing: theme.spacing) {
              Text(message.author.name).font(theme.headingFont)
              Text(message.timestamp).font(theme.captionFont)
            }
          }
          Text(message.body).padding(theme.spacing)
            .background(
              theme.color(mine ? "surfaceSecondary" : "surface"),
              in: RoundedRectangle(cornerRadius: theme.radius))
          if !message.attachments.isEmpty {
            MoleculeMessageAttachments(message.attachments, action: attachment)
          }
          if !message.reactions.isEmpty || add != nil {
            MoleculeMessageReactions(message.reactions, onToggle: reaction, onAdd: add)
          }
          if let replies = message.thread { MoleculeThreadIndicator(replies, onOpen: thread) }
        }
        if mine { avatar } else { Spacer() }
      }
      .accessibilityIdentifier("message-bubble." + message.id)
    }
  }

  public struct MoleculeMessageList: View {
    @Environment(\.moleculeTheme) private var theme
    private let messages: [ChatMessage]
    private let userID: String?
    private let separator: ((ChatMessage, Int) -> AnyView)?
    private let empty: AnyView?
    public init(
      _ messages: [ChatMessage], userID: String? = nil, emptyState: AnyView? = nil,
      separator: ((ChatMessage, Int) -> AnyView)? = nil
    ) {
      self.messages = messages
      self.userID = userID
      empty = emptyState
      self.separator = separator
    }
    public var body: some View {
      LazyVStack(spacing: theme.spacing) {
        if messages.isEmpty { empty }
        ForEach(Array(messages.enumerated()), id: \.element.id) { index, message in
          separator?(message, index)
          MoleculeMessageBubble(message, isSelf: message.isMine(userID))
        }
      }
    }
  }

  public struct MoleculeMessageComposer: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var draft: ChatMessage.Draft
    private let placeholder: String
    private let leading, trailing: AnyView?
    private let submit: (String) -> Void
    public init(
      draft: Binding<ChatMessage.Draft>, placeholder: String? = nil, leading: AnyView? = nil,
      trailing: AnyView? = nil, onSubmit: @escaping (String) -> Void
    ) {
      _draft = draft
      self.placeholder = placeholder ?? t("composer.placeholder", defaultValue: "Write a message…")
      self.leading = leading
      self.trailing = trailing
      submit = onSubmit
    }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        leading
        TextField(placeholder, text: $draft.text, axis: .vertical)
          .disabled(draft.disabled)
          .accessibilityIdentifier("message-composer.input")
          .onKeyPress { event in
            guard event.key == .return,
              let message = draft.enter(
                command: event.modifiers.contains(.command),
                control: event.modifiers.contains(.control))
            else { return .ignored }
            submit(message)
            return .handled
          }
        trailing
        MoleculeButton(t("composer.send", defaultValue: "Send"), id: "message-composer.send") {
          if let message = draft.submit() { submit(message) }
        }.disabled(!draft.canSend)
      }
    }
  }

  public struct MoleculeMessagePreview: View {
    @Environment(\.moleculeTheme) private var theme
    private let summary: ConversationSummary
    private let open: (() -> Void)?
    public init(_ summary: ConversationSummary, onOpen: (() -> Void)? = nil) {
      self.summary = summary
      open = onOpen
    }
    private var content: some View {
      HStack(spacing: theme.spacing) {
        Text(summary.initialsLabel).font(theme.headingFont).padding(theme.spacing)
          .background(theme.color("surfaceSecondary"), in: Circle())
          .overlay(alignment: .bottomTrailing) {
            if let presence = summary.presence {
              Circle().fill(theme.color(presence.token)).frame(
                width: theme.spacing, height: theme.spacing)
            }
          }
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: theme.spacing) {
          HStack(spacing: theme.spacing) {
            Text(summary.name).font(summary.unread > 0 ? theme.headingFont : theme.bodyFont)
            Spacer()
            Text(summary.timestamp).font(theme.captionFont)
          }
          HStack(spacing: theme.spacing) {
            if let icon = summary.channelIcon { Image(systemName: icon).accessibilityHidden(true) }
            Text(summary.preview).lineLimit(1)
            if let label = summary.badge {
              Text(summary.unread.formatted()).font(theme.headingFont).accessibilityLabel(
                Text(label))
            }
          }
        }
      }
      .padding(theme.spacing)
      .background(theme.color(summary.active ? "surfaceSecondary" : "surface"))
      .accessibilityAddTraits(summary.active ? .isSelected : [])
    }
    public var body: some View {
      Group {
        if let url = summary.destination {
          Link(destination: url) { content }
        } else if let open {
          Button(action: open) { content }
        } else {
          content
        }
      }.accessibilityIdentifier("message-preview")
    }
  }

  public struct MoleculeTypingIndicator: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private let pulse: TypingPulse
    private let animate: Bool
    public init(_ pulse: TypingPulse = .init(), animate: Bool = true) {
      self.pulse = pulse
      self.animate = animate
    }
    public var body: some View {
      if pulse.visible {
        let diameter = max(0, pulse.dotSize ?? theme.spacing)
        let paused = reduceMotion || !animate
        TimelineView(.animation(paused: paused)) { context in
          let scales = pulse.scales(
            at: context.date.timeIntervalSinceReferenceDate, reducedMotion: paused)
          HStack(spacing: theme.spacing) {
            ForEach(scales.indices, id: \.self) { i in
              Circle().fill(theme.color("textSecondary")).frame(width: diameter, height: diameter)
                .scaleEffect(scales[i])
            }
          }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(pulse.label()))
        .accessibilityIdentifier("typing-indicator")
      }
    }
  }

  public struct MoleculeNotificationFeed: View {
    @Environment(\.moleculeTheme) private var theme
    private let stream: NotificationStream
    private let label, id: String
    public init(
      _ stream: NotificationStream, label: String? = nil, id: String = "notification-feed"
    ) {
      self.stream = stream
      self.label = label ?? t("notificationFeed.label", defaultValue: "Notifications")
      self.id = id
    }
    private func content(_ item: NotificationStream.Item, now: Date) -> some View {
      HStack(alignment: .top, spacing: theme.spacing) {
        Image(systemName: item.icon).foregroundStyle(
          theme.color(item.unread ? "primary" : "textSecondary")
        ).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: theme.spacing) {
          HStack(spacing: theme.spacing) {
            Text(item.title).font(item.unread ? theme.headingFont : theme.bodyFont)
            Spacer()
            Text(item.relative(to: now)).font(theme.captionFont)
          }
          Text(item.body)
        }
      }
      .padding(theme.spacing)
      .background(theme.color("surface"), in: RoundedRectangle(cornerRadius: theme.radius))
      .overlay(alignment: .leading) {
        if item.unread {
          Capsule().fill(theme.color("primary")).frame(
            width: theme.spacingScale["xs"] ?? theme.spacing)
        }
      }
      .accessibilityIdentifier(id + "." + item.id)
    }
    public var body: some View {
      TimelineView(.periodic(from: Date(), by: 60)) { context in
        LazyVStack(alignment: .leading, spacing: theme.spacing) {
          ForEach(stream.items) { item in
            if let url = item.destination {
              Link(destination: url) { content(item, now: context.date) }
            } else {
              content(item, now: context.date)
            }
          }
        }
      }
      .accessibilityElement(children: .contain)
      .accessibilityLabel(Text(label))
      .accessibilityIdentifier(id)
    }
  }

  public struct MoleculeForumThreadRow: View {
    @Environment(\.moleculeTheme) private var theme
    private let discussion: DiscussionThread
    private let tags, votes: AnyView?
    private let open: (() -> Void)?
    public init(
      _ discussion: DiscussionThread, tags: AnyView? = nil, voteControls: AnyView? = nil,
      onOpen: (() -> Void)? = nil
    ) {
      self.discussion = discussion
      self.tags = tags
      votes = voteControls
      open = onOpen
    }
    private var heading: some View {
      Text(discussion.title).font(theme.headingFont).accessibilityAddTraits(.isHeader)
    }
    public var body: some View {
      HStack(alignment: .top, spacing: theme.spacing) {
        if let votes {
          votes
        } else if let score = discussion.score(hasControls: false) {
          Text(score)
        }
        VStack(alignment: .leading, spacing: theme.spacing) {
          HStack(spacing: theme.spacing) {
            let markers = discussion.markers()
            ForEach(markers.keys.sorted(), id: \.self) { symbol in
              Image(systemName: symbol).accessibilityLabel(Text(markers[symbol] ?? ""))
            }
            if let open {
              Button(action: open) { heading }
                .accessibilityLabel(Text(discussion.title))
                .accessibilityIdentifier("forum-thread-row-open")
            } else {
              heading
            }
          }
          if let excerpt = discussion.excerpt { Text(excerpt) }
          let metadata = discussion.metadata()
          if !metadata.isEmpty { Text(metadata.joined(separator: " · ")).font(theme.captionFont) }
          tags
        }
      }
      .buttonStyle(.borderless)
    }
  }
#endif
