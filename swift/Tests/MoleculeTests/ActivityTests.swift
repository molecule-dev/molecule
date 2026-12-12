import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class ActivityTests: XCTestCase {
  func testActivityFeed() throws {
    let avatar = try XCTUnwrap(URL(string: "https://example.org/face.png"))
    var item = ActivityStream.Item(
      id: "1", actor: "Ana", verb: "created", timestamp: "Today", target: "A card", body: "Body",
      icon: "star", avatar: avatar)
    XCTAssertEqual(item.graphic, .symbol("star"))
    XCTAssertEqual(item.summary, "Ana created A card")
    item.icon = nil
    XCTAssertEqual(item.graphic, .avatar(avatar))
    item.avatar = nil
    item.target = nil
    XCTAssertNil(item.graphic)
    XCTAssertEqual(item.summary, "Ana created")
    var feed = ActivityStream([], heading: "Today")
    XCTAssertFalse(feed.showList(hasEmptyState: true))
    XCTAssertTrue(feed.showList(hasEmptyState: false))
    feed.items.append(item)
    XCTAssertTrue(feed.showList(hasEmptyState: true))
    XCTAssertEqual(feed.heading, feed.items.first?.timestamp)
  }

  func testActivityTimeline() {
    let first = EventTimeline.Entry(
      id: "a", kind: "comment", title: "New comment", detail: "Hello", meta: "Yesterday")
    let second = EventTimeline.Entry(id: "b", kind: "edit", title: "Edited")
    let tone = EventTimeline.Tone(icon: "bubble", dotToken: "surface", iconToken: "info")
    var timeline = EventTimeline([first, second], tones: ["comment": tone])
    XCTAssertEqual(timeline.tone(for: first), tone)
    XCTAssertEqual(timeline.tone(for: second).icon, "calendar")
    timeline.fallback = .init(icon: "pencil")
    XCTAssertEqual(timeline.tone(for: second).icon, "pencil")
    XCTAssertTrue(timeline.connectsAfter(first))
    XCTAssertFalse(timeline.connectsAfter(second))
    timeline.events.reverse()
    XCTAssertTrue(timeline.connectsAfter(second))
  }

  func testAuditLogRow() {
    var entry = AuditEntry(
      id: "1", actor: "Sam", action: "edited", timestamp: "Today", target: "Plan",
      environment: "dev", traceID: "trace")
    XCTAssertEqual(entry.summary, "Sam edited Plan · Today [dev]")
    XCTAssertNil(entry.delta)
    entry.oldValue = "Before"
    XCTAssertEqual(entry.delta, .removed("Before"))
    entry.newValue = "After"
    XCTAssertEqual(entry.delta, .changed("Before", "After"))
    entry.oldValue = nil
    XCTAssertEqual(entry.delta, .added("After"))
    entry.environment = nil
    entry.target = nil
    XCTAssertEqual(entry.summary, "Sam edited · Today")
    XCTAssertEqual(entry.traceID, "trace")
  }

  func testInboxRow() throws {
    let french = try Translations(locale: "fr")
    var mail = MailSummary(sender: "Mina", subject: "Review", preview: "Hello", unread: true)
    XCTAssertEqual(mail.openLabel, "Mina Review")
    XCTAssertEqual(mail.starLabel(french), "Étoile")
    XCTAssertNil(mail.attachmentLabel())
    mail.starred = true
    mail.hasAttachment = true
    XCTAssertEqual(mail.starLabel(try Translations(locale: "en")), "Unstar")
    XCTAssertEqual(mail.attachmentLabel(french), "A un accessoire")
    XCTAssertTrue(mail.unread)
  }

  func testMessageBubble() throws {
    let message = ChatMessage(
      id: "1", author: .init(id: "a", name: "Ana"), body: "Hi", timestamp: "Now",
      attachments: [.init(id: "file", name: "photo", size: "2 MB")],
      reactions: [.init("👍", count: 2, reactedByMe: true)], thread: .init(1, lastReplyAt: "Today"))
    XCTAssertTrue(message.isMine("a"))
    XCTAssertFalse(message.isMine(nil))
    XCTAssertFalse(message.isMine("b"))
    XCTAssertEqual(message.attachments.first?.size, "2 MB")
    XCTAssertEqual(message.reactions.first?.reactedByMe, true)
    let english = try Translations(locale: "en")
    let russian = try Translations(locale: "ru")
    XCTAssertEqual(message.thread?.label(english), "1 reply")
    XCTAssertEqual(ChatMessage.Replies(3).label(english), "3 replies")
    XCTAssertEqual(ChatMessage.Replies(21).label(russian), "21 ответ")
    XCTAssertEqual(ChatMessage.Replies(22).label(russian), "22 ответа")
    XCTAssertEqual(ChatMessage.Replies(12).label(russian), "12 ответов")
    XCTAssertEqual(ChatMessage.Replies(0).label(try Translations(locale: "fr")), "0 réponse")
    var draft = ChatMessage.Draft("  \n")
    XCTAssertNil(draft.submit())
    draft.text = "  Send me \n"
    XCTAssertNil(draft.enter(command: false, control: false))
    draft.disabled = true
    XCTAssertNil(draft.enter(command: true, control: false))
    draft.disabled = false
    XCTAssertEqual(draft.enter(command: true, control: false), "Send me")
    XCTAssertEqual(draft.text, "")
    draft.text = "Next"
    draft.submitOnEnter = false
    XCTAssertNil(draft.enter(command: false, control: true))
    XCTAssertEqual(draft.submit(), "Next")
  }

  func testMessagePreview() {
    var summary = ConversationSummary(
      name: "  Ana  Beck Cole ", preview: "Hi", timestamp: "Today", presence: .away)
    XCTAssertEqual(summary.initialsLabel, "AB")
    XCTAssertEqual(summary.presence?.token, "warning")
    XCTAssertNil(summary.badge)
    summary.unread = 3
    XCTAssertEqual(summary.badge, "3 unread")
    summary.unreadLabel = "Three new"
    summary.initials = "MC"
    XCTAssertEqual(summary.badge, "Three new")
    XCTAssertEqual(summary.initialsLabel, "MC")
    XCTAssertEqual(ConversationSummary.initials(for: "👩‍💻 Jane"), "👩‍💻J")
    XCTAssertEqual(ConversationSummary.initials(for: ""), "")
  }

  func testTypingIndicator() throws {
    var pulse = TypingPulse()
    XCTAssertEqual(pulse.label(try Translations(locale: "fr")), "En train d'écrire…")
    let first = pulse.scales(at: 0, reducedMotion: false)
    XCTAssertEqual(first.count, 3)
    XCTAssertEqual(first, pulse.scales(at: 1.2, reducedMotion: false))
    XCTAssertNotEqual(first, pulse.scales(at: 0.4, reducedMotion: false))
    XCTAssertEqual(pulse.scales(at: 0.4, reducedMotion: true), [1, 1, 1])
    pulse.accessibilityLabel = "Ana"
    XCTAssertEqual(pulse.label(), "Ana")
    pulse.visible = false
    XCTAssertEqual(pulse.scales(at: 0, reducedMotion: false), [])
  }

  func testNotificationFeed() {
    var item = NotificationStream.Item(
      id: "1", icon: "bell", title: "Alert", body: "Update", createdAt: "1970-01-01T00:00:00Z",
      unread: true)
    func at(_ elapsed: TimeInterval) -> String {
      item.relative(to: Date(timeIntervalSince1970: elapsed))
    }
    XCTAssertEqual(at(-1), "0m")
    XCTAssertEqual(at(3599), "59m")
    XCTAssertEqual(at(3600), "1h")
    XCTAssertEqual(at(86399), "23h")
    XCTAssertEqual(at(86400), "1d")
    XCTAssertEqual(at(200000), "2d")
    item.createdAt = "1970-01-01T00:00:00.500Z"
    XCTAssertEqual(at(60), "0m")
    item.createdAt = "invalid"
    XCTAssertEqual(at(0), "")
    var stream = NotificationStream([item])
    XCTAssertEqual(stream.unread, 1)
    stream.items[0].unread = false
    XCTAssertEqual(stream.unread, 0)
  }

  func testForumThreadRow() throws {
    let french = try Translations(locale: "fr")
    var thread = DiscussionThread(title: "Question")
    XCTAssertTrue(thread.metadata().isEmpty)
    XCTAssertTrue(thread.markers().isEmpty)
    XCTAssertNil(thread.score(hasControls: false))
    thread.author = "Ana"
    thread.createdAt = "Today"
    thread.pinned = true
    thread.locked = true
    thread.replyCount = 3
    thread.viewCount = 0
    thread.voteScore = -1
    XCTAssertEqual(thread.metadata(french), ["Ana", "Today", "3 réponses", "0 vues"])
    XCTAssertEqual(thread.markers(french), ["pin.fill": "Épinglé", "lock.fill": "Verrouillé"])
    XCTAssertEqual(thread.score(hasControls: false, french), "-1 votes")
    XCTAssertNil(thread.score(hasControls: true, french))
  }
}

#if os(macOS) && canImport(SwiftUI)
  import AppKit
  import SwiftUI
  extension ActivityTests {
    @MainActor func testActivityViews() async {
      _ = NSApplication.shared
      let post = ChatMessage(
        id: "a", author: .init(id: "one", name: "Ana"), body: "Hello", timestamp: "Today",
        attachments: [.init(id: "f", name: "Photo")], reactions: [.init("👋", count: 1)],
        thread: .init(2))
      let views = [
        AnyView(
          MoleculeActivityFeed(.init([.init(id: "a", actor: "Ana", verb: "ran", timestamp: "Now")]))
        ),
        AnyView(MoleculeActivityTimeline(.init([.init(id: "a", kind: "event", title: "Hello")]))),
        AnyView(
          MoleculeAuditLogRow(
            .init(
              id: "a", actor: "Ana", action: "renamed", timestamp: "Today", oldValue: "A",
              newValue: "B"), onOpen: {})),
        AnyView(
          MoleculeInboxRow(
            .init(sender: "Ana", subject: "Test", unread: true), onOpen: {}, onToggleStar: {})),
        AnyView(MoleculeMessageList([post], userID: "one")),
        AnyView(MoleculeMessageComposer(draft: .constant(.init("Hi"))) { _ in }),
        AnyView(MoleculeMessagePreview(.init(name: "Ana", preview: "Hello", timestamp: "Now"))),
        AnyView(MoleculeTypingIndicator(animate: false)),
        AnyView(MoleculeTypingIndicator()),
        AnyView(
          MoleculeNotificationFeed(
            .init([
              .init(
                id: "a", icon: "bell", title: "News", body: "Update",
                createdAt: "2026-01-01T00:00:00Z")
            ]))),
        AnyView(MoleculeForumThreadRow(.init(title: "Questions", pinned: true), onOpen: {})),
      ]
      for view in views {
        let size = NSHostingView(rootView: view).fittingSize
        XCTAssertTrue(size.width.isFinite && size.height.isFinite)
        XCTAssertGreaterThan(size.width + size.height, 0)
      }
    }
  }
#endif
