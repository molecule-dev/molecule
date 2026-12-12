import Foundation
import MoleculeFeatures
import XCTest

final class ContactTests: XCTestCase {
  func testAddressDisplay() {
    var address = MailingAddress(
      line1: "10 River Rd", line2: "Unit 2", city: "Springfield", state: "IL", postalCode: "62701",
      country: "US")
    XCTAssertEqual(address.formatted(), "10 River Rd\nUnit 2\nSpringfield, IL 62701\nUS")
    XCTAssertEqual(
      address.formatted(inline: true), "10 River Rd, Unit 2, Springfield, IL 62701, US")
    address.city = nil
    address.line2 = " "
    XCTAssertEqual(address.formatted(), "10 River Rd\nIL 62701\nUS")
    XCTAssertEqual(MailingAddress(postalCode: "A1").formatted(), "A1")
    XCTAssertEqual(MailingAddress().formatted(), "")
  }

  func testContactDisplay() {
    var profile = ContactProfile(name: "J", email: "j+team@example.com", phone: "+1 (234) 555-0101")
    XCTAssertEqual(profile.mailLink?.absoluteString, "mailto:j+team@example.com")
    XCTAssertEqual(profile.callLink?.absoluteString, "tel:+12345550101")
    XCTAssertFalse(profile.showsDetails(.compact))
    XCTAssertTrue(profile.showsDetails(.card))
    XCTAssertTrue(profile.showsDetails(.row))
    profile.phone = "123;456"
    profile.email = "j@example.com?bcc=x"
    XCTAssertNil(profile.callLink)
    XCTAssertNil(profile.mailLink)
    profile.email = "j%0d%0a@example.com"
    XCTAssertEqual(profile.mailLink?.absoluteString, "mailto:j%250d%250a@example.com")
  }

  func testContactForm() throws {
    var draft = ContactDraft()
    draft.email = "j@example.com"
    draft.name = "Julia"
    draft.message = " "
    XCTAssertNil(draft.begin())
    draft.message = "Hello"
    let values = try XCTUnwrap(draft.begin())
    XCTAssertEqual(values.email, draft.email)
    XCTAssertEqual(values.name, draft.name)
    XCTAssertEqual(values.message, draft.message)
    XCTAssertNil(draft.begin())
    draft.finish(error: "Offline")
    XCTAssertEqual(draft.status, .failed("Offline"))
    XCTAssertEqual(draft.begin(), values)
    draft.finish()
    XCTAssertEqual(draft.status, .submitted)
    XCTAssertTrue(draft.email.isEmpty && draft.name.isEmpty && draft.message.isEmpty)
    XCTAssertFalse(draft.canSubmit)
  }

  func testAuthorBioCard() {
    var author = AuthorProfile(id: "j", name: "Julia")
    author.socials = [
      .website: "//example.com", .twitter: " @j ", .mastodon: "@j@social.example", .github: "j",
      .linkedin: "j",
    ]
    XCTAssertEqual(
      author.links.map { $0.url.absoluteString },
      [
        "https://twitter.com/j", "https://github.com/j", "https://www.linkedin.com/in/j",
        "https://social.example/@j", "https://example.com",
      ])
    XCTAssertEqual(
      AuthorProfile.Network.mastodon.resolve("j")?.absoluteString, "https://mastodon.social/@j")
    XCTAssertEqual(
      AuthorProfile.Network.github.resolve("https://example.org/a")?.host, "example.org")
    XCTAssertNil(AuthorProfile.Network.website.resolve("javascript:void(0)"))
    XCTAssertNil(AuthorProfile.Network.website.resolve("https://wrong@example.org"))
    XCTAssertNil(AuthorProfile.Network.mastodon.resolve("@j@a/b"))
  }

  func testAvatarStack() {
    let people = [" Ada van Rossum ", "Åsa", "Jo", "Tai", "Tao"].map { AvatarGroup.Person($0) }
    let group = AvatarGroup(people)
    XCTAssertEqual(group.visible.map(\.initials), ["AR", "Å", "J", "T"])
    XCTAssertEqual(group.overflow, 1)
    XCTAssertEqual(AvatarGroup(people, maximum: 0).overflow, 5)
    XCTAssertEqual(AvatarGroup(people, maximum: 9).overflow, 0)
    XCTAssertEqual(group.visible[1].alt, "Åsa")
    XCTAssertEqual(AvatarGroup.Person("A", alt: "Avatar").alt, "Avatar")
    XCTAssertNil(AvatarGroup.Person("B", image: URL(string: "file:///example")).image)
  }

  func testPresenceIndicator() {
    XCTAssertEqual(PresenceStatus.allCases.map(\.token), ["success", "warning", "error", "border"])
    let labels = PresenceStatus.allCases.map(\.label)
    XCTAssertEqual(Set(labels).count, 4)
    XCTAssertTrue(labels.allSatisfy { !$0.isEmpty && !$0.contains("{{status}}") })
  }

  func testNewsletterSignup() {
    var draft = NewsletterDraft()
    draft.email = "missing-domain"
    XCTAssertNil(draft.begin())
    draft.email = "a@example.com"
    XCTAssertEqual(draft.begin(), "a@example.com")
    XCTAssertEqual(draft.status, .submitting)
    XCTAssertNil(draft.begin())
    draft.finish(error: "Offline")
    XCTAssertEqual(draft.status, .failed("Offline"))
    XCTAssertEqual(draft.begin(), "a@example.com")
    draft.finish()
    XCTAssertEqual(draft.status, .submitted)
    XCTAssertTrue(draft.email.isEmpty)
    draft.finish(error: "Late")
    XCTAssertEqual(draft.status, .submitted)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension ContactTests {
    @MainActor func testAppleContactViews() {
      _ = MoleculeAddressDisplay(MailingAddress(city: "Springfield")).body
      _ = MoleculeContactDisplay(ContactProfile(name: "J")).body
      _ = MoleculeContactForm(onSubmit: { _ in }).body
      _ = MoleculeNewsletterSignup(onSubscribe: { _ in }).body
      _ = MoleculeAuthorBioCard(AuthorProfile(id: "j", name: "J")).body
      let person = AvatarGroup.Person("J")
      _ = MoleculeUserChip(person).body
      _ = MoleculeAvatarStack(AvatarGroup([person])).body
      _ = MoleculePresenceIndicator(.away).body
      _ = MoleculeAvatarWithPresence(.online) { MoleculeUserChip(person) }.body
    }
  }
#endif
