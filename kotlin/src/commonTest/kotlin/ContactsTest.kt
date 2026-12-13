package dev.molecule

import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class ContactsTest {
  private class InMemoryContactsProvider : ContactsProvider {
    val records = mutableListOf<DeviceContact>()
    var permission: ContactsPermissionStatus = ContactsPermissionStatus.Prompt
    var settingsOpened = false
    var pickedSelection: List<DeviceContact> = emptyList()
    var lastPickerOptions: ContactPickerOptions? = null
    private var nextId = 1

    override suspend fun getAll(options: ContactQueryOptions?): List<DeviceContact> {
      var list = records.toList()
      if (options?.query != null) {
        val q = options.query.lowercase()
        list = list.filter { q in formatContactDisplayName(it).lowercase() }
      }
      if (options?.sortBy == ContactSortBy.Name) {
        list =
          if (options.sortOrder == ContactSortOrder.Desc) {
            list.sortedByDescending { formatContactDisplayName(it).lowercase() }
          } else {
            list.sortedBy { formatContactDisplayName(it).lowercase() }
          }
      }
      if (options?.offset != null && options.offset > 0) {
        list = list.drop(options.offset)
      }
      if (options?.limit != null) {
        list = list.take(options.limit)
      }
      return list
    }

    override suspend fun getById(id: String): DeviceContact? = records.firstOrNull { it.id == id }

    override suspend fun search(
      query: String,
      options: ContactQueryOptions?,
    ): List<DeviceContact> = getAll((options ?: ContactQueryOptions()).copy(query = query))

    override suspend fun create(contact: DeviceContactInput): DeviceContact {
      val created =
        DeviceContact(
          id = contact.id ?: "contact-${nextId++}",
          name = contact.name,
          phones = contact.phones,
          emails = contact.emails,
          addresses = contact.addresses,
          organization = contact.organization,
          birthday = contact.birthday,
          note = contact.note,
          photo = contact.photo,
          urls = contact.urls,
          customFields = contact.customFields,
        )
      records.add(created)
      return created
    }

    override suspend fun update(
      id: String,
      contact: DeviceContactPatch,
    ): DeviceContact {
      val index = records.indexOfFirst { it.id == id }
      require(index >= 0) { "Contact not found: $id" }
      val current = records[index]
      val updated =
        current.copy(
          name = contact.name ?: current.name,
          phones = contact.phones ?: current.phones,
          emails = contact.emails ?: current.emails,
          addresses = contact.addresses ?: current.addresses,
          organization = contact.organization ?: current.organization,
          birthday = contact.birthday ?: current.birthday,
          note = contact.note ?: current.note,
          photo = contact.photo ?: current.photo,
          urls = contact.urls ?: current.urls,
          customFields = contact.customFields ?: current.customFields,
        )
      records[index] = updated
      return updated
    }

    override suspend fun delete(id: String) {
      records.removeAll { it.id == id }
    }

    override suspend fun pick(options: ContactPickerOptions?): List<DeviceContact> {
      lastPickerOptions = options
      return if (options?.multiple == true) pickedSelection else pickedSelection.take(1)
    }

    override suspend fun getPermissionStatus(): ContactsPermissionStatus = permission

    override suspend fun requestPermission(): ContactsPermissionStatus {
      permission = ContactsPermissionStatus.Granted
      return permission
    }

    override suspend fun openSettings() {
      settingsOpened = true
    }

    override suspend fun getCapabilities(): ContactsCapabilities =
      ContactsCapabilities(
        supported = true,
        canRead = true,
        canWrite = true,
        hasPicker = true,
        supportsPhotos = true,
        maxResults = 1000,
      )
  }

  @Test
  fun registryBondingAndProviderCrudSearchPickAndPermissionsWork() =
    runTest {
      val registry = Registry()
      assertFalse(registry.isBonded(contactsKey))
      assertFailsWith<IllegalStateException> { registry.getProvider(contactsKey) }

      val provider = InMemoryContactsProvider()
      registry.bond(contactsKey, provider)
      assertTrue(registry.isBonded(contactsKey))
      assertSame(provider, registry.getProvider(contactsKey))

      val alice =
        provider.create(
          DeviceContactInput(
            name = ContactName(given = "Alice", family = "Zephyr"),
            phones = listOf(ContactPhoneNumber("5551234567", label = "mobile", isPrimary = true)),
            emails = listOf(ContactEmailAddress("alice@example.com", label = "work", isPrimary = true)),
            addresses =
              listOf(
                ContactPostalAddress(
                  street = "123 Main St",
                  street2 = "Apt 4B",
                  city = "Anytown",
                  state = "CA",
                  postalCode = "12345",
                  country = "USA",
                  label = "home",
                ),
              ),
            organization = ContactOrganization(company = "ACME", title = "Engineer", department = "R&D"),
            birthday = "1990-01-15",
            note = "Key contact",
            urls = listOf(ContactUrl("https://example.com", label = "website")),
            customFields = mapOf("tier" to "vip"),
          ),
        )
      val bob = provider.create(DeviceContactInput(name = ContactName(display = "Bob Adams")))

      assertEquals(alice, provider.getById(alice.id))
      assertNull(provider.getById("missing"))

      val sortedDesc =
        provider.getAll(
          ContactQueryOptions(
            fields = listOf(ContactField.Name, ContactField.Phones),
            sortBy = ContactSortBy.Name,
            sortOrder = ContactSortOrder.Desc,
            limit = 2,
            offset = 0,
          ),
        )
      assertEquals(listOf(bob.id, alice.id), sortedDesc.map { it.id })
      assertEquals(listOf(alice), provider.search("alice"))

      val updated = provider.update(alice.id, DeviceContactPatch(note = "Updated note"))
      assertEquals("Updated note", updated.note)

      provider.pickedSelection = listOf(updated, bob)
      assertEquals(2, provider.pick(ContactPickerOptions(multiple = true, fields = listOf(ContactField.Name))).size)
      assertEquals(1, provider.pick(ContactPickerOptions(multiple = false)).size)
      assertEquals(false, provider.lastPickerOptions?.multiple)

      assertEquals(ContactsPermissionStatus.Prompt, provider.getPermissionStatus())
      assertEquals(ContactsPermissionStatus.Granted, provider.requestPermission())
      provider.openSettings()
      assertTrue(provider.settingsOpened)

      val caps = provider.getCapabilities()
      assertTrue(caps.supported && caps.canRead && caps.canWrite && caps.hasPicker && caps.supportsPhotos)
      assertEquals(1000, caps.maxResults)

      provider.delete(alice.id)
      assertNull(provider.getById(alice.id))
    }

  @Test
  fun formatContactDisplayNameAndInitialsHandleAllNameCombinations() {
    assertEquals(
      "Display Name",
      formatContactDisplayName(DeviceContact("1", ContactName(display = "Display Name", given = "Ignored"))),
    )
    assertEquals(
      "John Doe",
      formatContactDisplayName(DeviceContact("1", ContactName(given = "John", family = "Doe"))),
    )
    assertEquals(
      "Dr. John Michael Smith Jr.",
      formatContactDisplayName(
        DeviceContact(
          "1",
          ContactName(prefix = "Dr.", given = "John", middle = "Michael", family = "Smith", suffix = "Jr."),
        ),
      ),
    )
    assertEquals("Unknown", formatContactDisplayName(DeviceContact("1", ContactName())))
    assertEquals(
      "Unbekannt",
      formatContactDisplayName(DeviceContact("1", ContactName())) { key, _ ->
        assertEquals("contacts.unknown", key)
        "Unbekannt"
      },
    )

    assertEquals("JD", getContactInitials(DeviceContact("1", ContactName(given = "john", family = "doe"))))
    assertEquals("JD", getContactInitials(DeviceContact("1", ContactName(display = "John Doe"))))
    assertEquals("JD", getContactInitials(DeviceContact("1", ContactName(display = "John Michael Doe"))))
    assertEquals("MA", getContactInitials(DeviceContact("1", ContactName(display = "Madonna"))))
    assertEquals("??", getContactInitials(DeviceContact("1", ContactName())))
    assertEquals("??", getContactInitials(DeviceContact("1", ContactName(display = "   "))))
  }

  @Test
  fun primaryPhoneEmailAndPhoneNumberFormattingMatchContract() {
    val withPrimary =
      DeviceContact(
        id = "1",
        name = ContactName(display = "Test"),
        phones = listOf(ContactPhoneNumber("555-1111"), ContactPhoneNumber("555-2222", isPrimary = true)),
        emails =
          listOf(
            ContactEmailAddress("first@example.com"),
            ContactEmailAddress("primary@example.com", isPrimary = true),
          ),
      )
    assertEquals("555-2222", getPrimaryContactPhone(withPrimary)?.number)
    assertEquals("primary@example.com", getPrimaryContactEmail(withPrimary)?.address)

    val withoutPrimary =
      DeviceContact(
        id = "2",
        name = ContactName(display = "Test"),
        phones = listOf(ContactPhoneNumber("555-1111"), ContactPhoneNumber("555-2222")),
        emails = listOf(ContactEmailAddress("first@example.com"), ContactEmailAddress("second@example.com")),
      )
    assertEquals("555-1111", getPrimaryContactPhone(withoutPrimary)?.number)
    assertEquals("first@example.com", getPrimaryContactEmail(withoutPrimary)?.address)

    val empty = DeviceContact(id = "3", name = ContactName(display = "Empty"))
    assertNull(getPrimaryContactPhone(empty))
    assertNull(getPrimaryContactEmail(empty))

    assertEquals("(555) 123-4567", formatContactPhoneNumber(ContactPhoneNumber("5551234567")))
    assertEquals("(555) 123-4567", formatContactPhoneNumber(ContactPhoneNumber("(555) 123-4567")))
    assertEquals("+1 (555) 123-4567", formatContactPhoneNumber(ContactPhoneNumber("15551234567")))
    assertEquals("+1 (555) 123-4567", formatContactPhoneNumber(ContactPhoneNumber("+1-555-123-4567")))
    assertEquals("+44 20 7946 0958", formatContactPhoneNumber(ContactPhoneNumber("+44 20 7946 0958")))
    assertEquals("911", formatContactPhoneNumber(ContactPhoneNumber("911")))
    assertEquals("25551234567", formatContactPhoneNumber(ContactPhoneNumber("25551234567")))
  }
}
