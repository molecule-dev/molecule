# frozen_string_literal: true

require 'stringio'
require 'zlib'
require_relative 'tar_path'

module Molecule
  module Providers
    module ProjectArchive
      # POSIX ustar header encoding/decoding helpers.
      module TarHeader
        BLOCK_SIZE = 512
        NAME_SIZE = 100
        PREFIX_SIZE = 155
        CHECKSUM_OFFSET = 148
        CHECKSUM_SIZE = 8
        DEFAULT_FILE_MODE = 0o644
        DEFAULT_DIRECTORY_MODE = 0o755
        MODE_MASK = 0o777

        module_function

        def split_path(path)
          return [path, ''] if path.bytesize <= NAME_SIZE

          parts = TarPath.segments_of(path)
          (1...parts.length).each do |i|
            prefix = parts[0...i].join('/')
            name = parts[i..].join('/')
            return [name, prefix] if prefix.bytesize <= PREFIX_SIZE && name.bytesize <= NAME_SIZE
          end
          raise "Path \"#{TarPath.describe_path(path)}\" (#{path.bytesize} bytes) cannot be represented in the ustar " \
                "format: it needs a \"/\" split with at most #{PREFIX_SIZE} bytes of prefix and " \
                "#{NAME_SIZE} bytes of name."
        end

        def build(entry, path, is_dir)
          name, prefix = split_path(is_dir ? "#{path}/" : path)
          header = "\0".b * BLOCK_SIZE
          fill_fields(header, entry, name, prefix, is_dir)
          stamp_checksum(header)
        end

        def fill_fields(header, entry, name, prefix, is_dir)
          mode = (entry[:mode] || (is_dir ? DEFAULT_DIRECTORY_MODE : DEFAULT_FILE_MODE)) & MODE_MASK
          size = is_dir ? 0 : entry[:content].to_s.bytesize
          write_str(header, name, 0, NAME_SIZE)
          write_octal(header, mode, 100, 8)
          write_octal(header, 0, 108, 8)
          write_octal(header, 0, 116, 8)
          write_octal(header, size, 124, 12)
          write_octal(header, entry[:mtime] || 0, 136, 12)
          fill_ustar_tail(header, is_dir, prefix)
        end

        def fill_ustar_tail(header, is_dir, prefix)
          write_str(header, is_dir ? '5' : '0', 156, 1)
          write_str(header, "ustar\0", 257, 6)
          write_str(header, '00', 263, 2)
          write_octal(header, 0, 329, 8)
          write_octal(header, 0, 337, 8)
          write_str(header, prefix, 345, PREFIX_SIZE)
        end

        def stamp_checksum(header)
          header[CHECKSUM_OFFSET, CHECKSUM_SIZE] = ' ' * CHECKSUM_SIZE
          unsigned, = compute_checksums(header)
          write_str(header, format("%06o\0 ", unsigned), CHECKSUM_OFFSET, CHECKSUM_SIZE)
          header
        end

        def write_str(header, value, offset, size)
          bytes = value.to_s.b
          if bytes.bytesize > size
            raise "Value \"#{TarPath.describe_path(value.to_s)}\" does not fit in a #{size}-byte tar header field."
          end

          header[offset, bytes.bytesize] = bytes
        end

        def write_octal(header, value, offset, size)
          unless value.is_a?(Numeric) && value.to_f.finite? && value >= 0
            raise "Cannot encode #{value} as a tar octal field."
          end

          digits = size - 1
          oct = value.floor.to_s(8)
          if oct.length > digits
            raise "Value #{value} does not fit in a #{digits}-digit octal tar header field (max #{(8**digits) - 1})."
          end

          write_str(header, oct.rjust(digits, '0'), offset, digits)
        end

        def read_octal(header, offset, size, field)
          trimmed = header.byteslice(offset, size).tr("\0", ' ').strip
          return 0 if trimmed.empty?
          unless /\A[0-7]+\z/.match?(trimmed)
            raise "Corrupt tar header: the \"#{field}\" field is not a valid octal numeric field."
          end

          trimmed.to_i(8)
        end

        def read_str(header, offset, size)
          field = header.byteslice(offset, size)
          nul = field.index("\0".b)
          (nul ? field.byteslice(0, nul) : field).force_encoding(Encoding::UTF_8)
        end

        def compute_checksums(header)
          unsigned = 0
          signed = 0
          BLOCK_SIZE.times do |i|
            byte = i >= CHECKSUM_OFFSET && i < CHECKSUM_OFFSET + CHECKSUM_SIZE ? 0x20 : header.getbyte(i)
            unsigned += byte
            signed += byte > 0x7f ? byte - 0x100 : byte
          end
          [unsigned, signed]
        end
      end

      # Stateful POSIX ustar parser enforcing checksums, tar-slip, collisions, and byte caps.
      class TarParser
        def initialize(buf, cap)
          @buf = buf
          @cap = cap
          @entries = []
          @seen = {}
          @offset = 0
          @total_bytes = 0
          @saw_eoa = false
        end

        def parse
          while @offset + TarHeader::BLOCK_SIZE <= @buf.bytesize
            header = @buf.byteslice(@offset, TarHeader::BLOCK_SIZE)
            break (@saw_eoa = true) if zero_block?(header)

            read_entry(header, @offset / TarHeader::BLOCK_SIZE)
          end
          raise eoa_missing_error unless @saw_eoa

          @entries
        end

        private

        def eoa_missing_error
          'Corrupt tar archive: the end-of-archive marker is missing — the archive is truncated.'
        end

        def zero_block?(block) = block.count("\0".b) == block.bytesize

        def read_entry(header, block_index)
          verify_header!(header, block_index)
          typeflag = read_typeflag!(header, block_index)
          path = extract_entry_path(header, typeflag)
          size = typeflag == '5' ? 0 : TarHeader.read_octal(header, 124, 12, 'size')
          append_entry(header, path, typeflag, size)
        end

        def verify_header!(header, block_index)
          stored = TarHeader.read_octal(header, TarHeader::CHECKSUM_OFFSET, TarHeader::CHECKSUM_SIZE, 'chksum')
          unsigned, signed = TarHeader.compute_checksums(header)
          unless stored == unsigned || stored == signed
            raise "Corrupt tar archive: header checksum mismatch at block #{block_index} — the archive has been " \
                  'truncated, corrupted, or tampered with.'
          end
          return if header.byteslice(257, 5) == 'ustar'

          raise "Unsupported tar archive at block #{block_index}: the \"ustar\" magic is missing."
        end

        def read_typeflag!(header, block_index)
          byte = header.getbyte(156)
          flag = byte.zero? ? '0' : byte.chr
          return flag if %w[0 5].include?(flag)

          raise "Unsupported tar entry type at block #{block_index}: only regular files (\"0\") and " \
                'directories ("5") are supported.'
        end

        def extract_entry_path(header, typeflag)
          name = TarHeader.read_str(header, 0, TarHeader::NAME_SIZE)
          prefix = TarHeader.read_str(header, 345, TarHeader::PREFIX_SIZE)
          raw = prefix.empty? ? name : "#{prefix}/#{name}"
          path = typeflag == '5' ? raw.sub(%r{/+\z}, '') : raw
          TarPath.assert_safe_path(path, 'tar entry path')
          TarPath.check_collision!(@seen, path, duplicate: false)
          path
        end

        def append_entry(header, path, typeflag, size)
          check_size_cap!(path, size)
          data_start = @offset + TarHeader::BLOCK_SIZE
          if data_start + size > @buf.bytesize
            raise "Corrupt tar archive: entry \"#{TarPath.describe_path(path)}\" claims #{size} bytes " \
                  'but the archive ends early.'
          end

          @entries << build_entry_hash(header, path, typeflag, data_start, size)
          @offset = data_start + ((size.to_f / TarHeader::BLOCK_SIZE).ceil * TarHeader::BLOCK_SIZE)
        end

        def check_size_cap!(path, size)
          @total_bytes += size
          return unless @total_bytes > @cap

          raise "Tar archive contents are too large: entry \"#{TarPath.describe_path(path)}\" pushes the total " \
                "past the #{@cap}-byte maxUncompressedBytes cap."
        end

        def build_entry_hash(header, path, typeflag, data_start, size)
          { path:, content: @buf.byteslice(data_start, size),
            mode: TarHeader.read_octal(header, 100, 8, 'mode') & TarHeader::MODE_MASK,
            mtime: TarHeader.read_octal(header, 136, 12, 'mtime'),
            type: typeflag == '5' ? 'directory' : 'file' }
        end
      end

      # Canonical path model, POSIX ustar tar, and bounded gzip codec.
      module Tar
        BLOCK_SIZE = TarHeader::BLOCK_SIZE
        DEFAULT_MAX_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024

        module_function

        def segments_of(path) = TarPath.segments_of(path)
        def normalize_part_path(path) = TarPath.normalize_part_path(path)
        def path_collision_key(path) = TarPath.path_collision_key(path)
        def describe_path(path) = TarPath.describe_path(path)
        def assert_safe_part_path(path) = TarPath.assert_safe_path(path, 'part path')
        def assert_safe_entry_path(path) = TarPath.assert_safe_path(path, 'tar entry path')

        def resolve_max_uncompressed_bytes(limits = nil)
          cap = limits&.dig(:maxUncompressedBytes) || limits&.dig(:max_uncompressed_bytes) ||
                DEFAULT_MAX_UNCOMPRESSED_BYTES
          unless cap.is_a?(Numeric) && cap.to_f.finite? && cap.positive?
            raise ArgumentError, "Invalid maxUncompressedBytes: #{cap} (expected a positive number of bytes)."
          end

          cap.floor
        end

        def create_tar(entries)
          seen = {}
          out = String.new(encoding: Encoding::ASCII_8BIT)
          entries.each { |entry| append_tar_entry(out, seen, entry.transform_keys(&:to_sym)) }
          out << ("\0" * (BLOCK_SIZE * 2))
        end

        def append_tar_entry(out, seen, entry)
          dir = entry[:type] == 'directory'
          path = dir ? entry[:path].sub(%r{/+\z}, '') : entry[:path]
          assert_safe_entry_path(path)
          TarPath.check_collision!(seen, path, duplicate: true)
          out << TarHeader.build(entry, path, dir)
          append_padded_content(out, entry[:content].to_s.b) unless dir
        end

        def append_padded_content(out, content)
          return if content.empty?

          out << content
          rem = content.bytesize % BLOCK_SIZE
          out << ("\0" * (BLOCK_SIZE - rem)) unless rem.zero?
        end

        def parse_tar(data, limits = nil)
          cap = resolve_max_uncompressed_bytes(limits)
          buf = data.to_s.b
          validate_tar_buffer!(buf, cap)
          TarParser.new(buf, cap).parse
        end

        def validate_tar_buffer!(buf, cap)
          raise 'Corrupt tar archive: the archive is empty (0 bytes).' if buf.empty?
          unless (buf.bytesize % BLOCK_SIZE).zero?
            raise "Corrupt tar archive: length #{buf.bytesize} is not a multiple of #{BLOCK_SIZE} bytes."
          end
          return unless buf.bytesize > cap

          raise "Tar archive is too large: #{buf.bytesize} bytes exceeds the #{cap}-byte maxUncompressedBytes cap."
        end

        def gzip_bytes(data)
          out = StringIO.new(String.new(encoding: Encoding::ASCII_8BIT))
          Zlib::GzipWriter.wrap(out) { |writer| writer.write(data.to_s.b) }
          out.string
        end

        def gunzip_bytes(data, limits = nil)
          cap = resolve_max_uncompressed_bytes(limits)
          buf = data.to_s.b
          check_gzip_isize!(buf, cap)
          inflate_capped(buf, cap)
        end

        def check_gzip_isize!(buf, cap)
          return unless buf.bytesize >= 8 && cap < 0x1_0000_0000

          declared = buf.byteslice(-4, 4).unpack1('V')
          return unless declared > cap

          raise "Refusing to decompress: the gzip stream declares #{declared} uncompressed bytes, past the " \
                "#{cap}-byte maxUncompressedBytes cap."
        end

        def inflate_capped(buf, cap)
          out = String.new(encoding: Encoding::ASCII_8BIT)
          Zlib::GzipReader.wrap(StringIO.new(buf)) { |reader| read_gzip_chunks(reader, out, cap) }
          out
        rescue Zlib::Error
          raise 'Corrupt artifact: the bytes are not a valid gzip stream.'
        end

        def read_gzip_chunks(reader, out, cap)
          while (chunk = reader.read([65_536, cap - out.bytesize + 1].min))
            out << chunk
            next unless out.bytesize > cap

            raise "Refusing to decompress: the gzip stream expands past the #{cap}-byte " \
                  'maxUncompressedBytes cap (possible decompression bomb).'
          end
        end
      end
    end
  end
end
