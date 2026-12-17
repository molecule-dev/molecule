/**
 * ZIP record layout constants (PKWARE APPNOTE.TXT 6.3.10).
 *
 * @module
 */

/** Local file header signature (`PK\x03\x04`). */
export const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50
/** Fixed size of a local file header, before its name and extra field. */
export const LOCAL_FILE_HEADER_SIZE = 30

/** Central directory file header signature (`PK\x01\x02`). */
export const CENTRAL_DIRECTORY_HEADER_SIGNATURE = 0x02014b50
/** Fixed size of a central directory file header, before its name, extra field and comment. */
export const CENTRAL_DIRECTORY_HEADER_SIZE = 46

/** End of central directory record signature (`PK\x05\x06`). */
export const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50
/** Fixed size of the end of central directory record, before its comment. */
export const END_OF_CENTRAL_DIRECTORY_SIZE = 22

/** ZIP64 end of central directory record signature (`PK\x06\x06`). */
export const ZIP64_END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06064b50
/** Fixed size of the ZIP64 end of central directory record. */
export const ZIP64_END_OF_CENTRAL_DIRECTORY_SIZE = 56
/** ZIP64 end of central directory locator signature (`PK\x06\x07`). */
export const ZIP64_LOCATOR_SIGNATURE = 0x07064b50
/** Size of the ZIP64 end of central directory locator. */
export const ZIP64_LOCATOR_SIZE = 20
/** Header ID of the ZIP64 extended information extra field. */
export const ZIP64_EXTRA_TAG = 0x0001

/** Longest a 16-bit field (name, extra, comment length, entry count) can count. */
export const MAX_UINT16 = 0xffff
/** Longest a 32-bit size or offset field can hold; the value itself means "see ZIP64". */
export const MAX_UINT32 = 0xffffffff

/** Compression method 0: stored (no compression). */
export const METHOD_STORE = 0
/** Compression method 8: DEFLATE. */
export const METHOD_DEFLATE = 8

/** General purpose flag bit 0: the entry is encrypted. */
export const FLAG_ENCRYPTED = 0x0001
/** General purpose flag bit 3: sizes and CRC follow the data in a data descriptor. */
export const FLAG_DATA_DESCRIPTOR = 0x0008
/** General purpose flag bit 6: strong encryption. */
export const FLAG_STRONG_ENCRYPTION = 0x0040
/** General purpose flag bit 11: the name and comment are UTF-8 (language encoding flag). */
export const FLAG_UTF8 = 0x0800
/** General purpose flag bit 13: the central directory is encrypted. */
export const FLAG_ENCRYPTED_CENTRAL_DIRECTORY = 0x2000

/** "Version made by": host Unix (3), APPNOTE 6.3 — Unix so the file mode is read. */
export const VERSION_MADE_BY = (3 << 8) | 63
/** "Version needed to extract" for a stored file. */
export const VERSION_NEEDED_STORE = 10
/** "Version needed to extract" for a DEFLATE file or a directory. */
export const VERSION_NEEDED_DEFLATE = 20

/** Unix file-type mask of a mode (`S_IFMT`). */
export const UNIX_TYPE_MASK = 0o170000
/** Unix file type: regular file. */
export const UNIX_TYPE_FILE = 0o100000
/** Unix file type: directory. */
export const UNIX_TYPE_DIRECTORY = 0o040000
/** Unix file type: symbolic link. */
export const UNIX_TYPE_SYMLINK = 0o120000
/**
 * Unix file type: FIFO. Info-ZIP records data piped through stdin (`mysqldump | zip`) with the
 * pipe's mode; the entry holds ordinary file contents, and is read as a file.
 */
export const UNIX_TYPE_FIFO = 0o010000
/** MS-DOS attribute bit: directory. */
export const DOS_ATTRIBUTE_DIRECTORY = 0x10

/** External attributes this bond writes for a file: regular, mode 0644. */
export const EXTERNAL_ATTRIBUTES_FILE = (UNIX_TYPE_FILE | 0o644) * 0x10000
/** External attributes this bond writes for a directory: directory, mode 0755, MS-DOS bit. */
export const EXTERNAL_ATTRIBUTES_DIRECTORY =
  (UNIX_TYPE_DIRECTORY | 0o755) * 0x10000 + DOS_ATTRIBUTE_DIRECTORY
