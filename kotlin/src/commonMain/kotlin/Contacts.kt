package dev.molecule

data class ContactPhoneNumber(
  val number: String,
  val label: String? = null,
  val isPrimary: Boolean = false,
)

data class ContactEmailAddress(
  val address: String,
  val label: String? = null,
  val isPrimary: Boolean = false,
)

data class ContactPostalAddress(
  val street: String? = null,
  val street2: String? = null,
  val city: String? = null,
  val state: String? = null,
  val postalCode: String? = null,
  val country: String? = null,
  val label: String? = null,
  val formatted: String? = null,
)

data class ContactOrganization(
  val company: String? = null,
  val title: String? = null,
  val department: String? = null,
)

data class ContactName(
  val display: String? = null,
  val given: String? = null,
  val middle: String? = null,
  val family: String? = null,
  val prefix: String? = null,
  val suffix: String? = null,
)

data class ContactUrl(
  val url: String,
  val label: String? = null,
)

data class DeviceContact(
  val id: String,
  val name: ContactName,
  val phones: List<ContactPhoneNumber>? = null,
  val emails: List<ContactEmailAddress>? = null,
  val addresses: List<ContactPostalAddress>? = null,
  val organization: ContactOrganization? = null,
  val birthday: String? = null,
  val note: String? = null,
  val photo: String? = null,
  val urls: List<ContactUrl>? = null,
  val customFields: Map<String, String>? = null,
)

data class DeviceContactInput(
  val id: String? = null,
  val name: ContactName,
  val phones: List<ContactPhoneNumber>? = null,
  val emails: List<ContactEmailAddress>? = null,
  val addresses: List<ContactPostalAddress>? = null,
  val organization: ContactOrganization? = null,
  val birthday: String? = null,
  val note: String? = null,
  val photo: String? = null,
  val urls: List<ContactUrl>? = null,
  val customFields: Map<String, String>? = null,
)

data class DeviceContactPatch(
  val name: ContactName? = null,
  val phones: List<ContactPhoneNumber>? = null,
  val emails: List<ContactEmailAddress>? = null,
  val addresses: List<ContactPostalAddress>? = null,
  val organization: ContactOrganization? = null,
  val birthday: String? = null,
  val note: String? = null,
  val photo: String? = null,
  val urls: List<ContactUrl>? = null,
  val customFields: Map<String, String>? = null,
)

enum class ContactField(
  val wire: String,
) {
  Id("id"),
  Name("name"),
  Phones("phones"),
  Emails("emails"),
  Addresses("addresses"),
  Organization("organization"),
  Birthday("birthday"),
  Note("note"),
  Photo("photo"),
  Urls("urls"),
  CustomFields("customFields"),
}

enum class ContactSortBy(
  val wire: String,
) {
  Name("name"),
  Created("created"),
  Modified("modified"),
}

enum class ContactSortOrder(
  val wire: String,
) {
  Asc("asc"),
  Desc("desc"),
}

data class ContactQueryOptions(
  val query: String? = null,
  val fields: List<ContactField>? = null,
  val sortBy: ContactSortBy? = null,
  val sortOrder: ContactSortOrder? = null,
  val limit: Int? = null,
  val offset: Int? = null,
)

data class ContactPickerOptions(
  val multiple: Boolean? = null,
  val fields: List<ContactField>? = null,
)

enum class ContactsPermissionStatus(
  val wire: String,
) {
  Granted("granted"),
  Denied("denied"),
  Limited("limited"),
  Prompt("prompt"),
  Unsupported("unsupported"),
}

data class ContactsCapabilities(
  val supported: Boolean,
  val canRead: Boolean,
  val canWrite: Boolean,
  val hasPicker: Boolean,
  val supportsPhotos: Boolean,
  val maxResults: Int? = null,
)

interface ContactsProvider {
  suspend fun getAll(options: ContactQueryOptions? = null): List<DeviceContact>

  suspend fun getById(id: String): DeviceContact?

  suspend fun search(
    query: String,
    options: ContactQueryOptions? = null,
  ): List<DeviceContact>

  suspend fun create(contact: DeviceContactInput): DeviceContact

  suspend fun update(
    id: String,
    contact: DeviceContactPatch,
  ): DeviceContact

  suspend fun delete(id: String)

  suspend fun pick(options: ContactPickerOptions? = null): List<DeviceContact>

  suspend fun getPermissionStatus(): ContactsPermissionStatus

  suspend fun requestPermission(): ContactsPermissionStatus

  suspend fun openSettings()

  suspend fun getCapabilities(): ContactsCapabilities
}

val contactsKey = Key<ContactsProvider>("contacts")

private val whitespaceRegex = Regex("""\s+""")

fun formatContactDisplayName(
  contact: DeviceContact,
  translate: ((key: String, defaultValue: String) -> String)? = null,
): String {
  val name = contact.name
  if (!name.display.isNullOrEmpty()) return name.display

  val parts =
    buildList {
      if (!name.prefix.isNullOrEmpty()) add(name.prefix)
      if (!name.given.isNullOrEmpty()) add(name.given)
      if (!name.middle.isNullOrEmpty()) add(name.middle)
      if (!name.family.isNullOrEmpty()) add(name.family)
      if (!name.suffix.isNullOrEmpty()) add(name.suffix)
    }

  return if (parts.isNotEmpty()) {
    parts.joinToString(" ")
  } else {
    translate?.invoke("contacts.unknown", "Unknown") ?: "Unknown"
  }
}

fun getPrimaryContactPhone(contact: DeviceContact): ContactPhoneNumber? =
  contact.phones?.firstOrNull { it.isPrimary } ?: contact.phones?.firstOrNull()

fun getPrimaryContactEmail(contact: DeviceContact): ContactEmailAddress? =
  contact.emails?.firstOrNull { it.isPrimary } ?: contact.emails?.firstOrNull()

fun formatContactPhoneNumber(phone: ContactPhoneNumber): String {
  val digits = phone.number.filter { it in '0'..'9' }
  if (digits.length == 10) {
    return "(${digits.substring(0, 3)}) ${digits.substring(3, 6)}-${digits.substring(6)}"
  }
  if (digits.length == 11 && digits[0] == '1') {
    return "+1 (${digits.substring(1, 4)}) ${digits.substring(4, 7)}-${digits.substring(7)}"
  }
  return phone.number
}

fun getContactInitials(contact: DeviceContact): String {
  val name = contact.name
  if (!name.given.isNullOrEmpty() && !name.family.isNullOrEmpty()) {
    return "${name.given[0]}${name.family[0]}".uppercase()
  }
  if (!name.display.isNullOrEmpty()) {
    val trimmed = name.display.trim()
    if (trimmed.isNotEmpty()) {
      val parts = trimmed.split(whitespaceRegex)
      if (parts.size >= 2) {
        return "${parts.first()[0]}${parts.last()[0]}".uppercase()
      }
      return trimmed.take(2).uppercase()
    }
  }
  return "??"
}
