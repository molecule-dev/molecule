# frozen_string_literal: true

require 'zlib'

module Molecule
  module Utilities
    module ExportPptx
      # Pure-Ruby DEFLATE PKZIP writer for OOXML (.pptx) packages.
      module ZipWriter
        SIG_LOCAL = 0x04034b50
        SIG_CENTRAL = 0x02014b50
        SIG_EOCD = 0x06054b50
        METHOD_DEFLATE = 8
        VERSION_NEEDED = 20
        VERSION_MADE_BY = 0x031e

        module_function

        def build(entries)
          local_chunks = []
          central_chunks = []
          offset = 0
          entries.each do |entry|
            offset = write_entry(entry, offset, local_chunks, central_chunks)
          end
          finish_archive(local_chunks, central_chunks, entries.length)
        end

        def write_entry(entry, offset, local_chunks, central_chunks)
          meta = compress_entry(entry)
          local = local_header(meta)
          local_chunks.push(local, meta[:name_buf], meta[:compressed])
          central_chunks.push(central_header(meta, offset), meta[:name_buf])
          offset + local.bytesize + meta[:name_buf].bytesize + meta[:comp_size]
        end

        def compress_entry(entry)
          name = entry[:name].to_s
          name_buf = name.encode(Encoding::UTF_8).b
          raw = entry[:data].to_s.b
          compressed = deflate_raw(raw)
          flags = name_buf.bytesize == name.length ? 0 : 0x0800
          {
            name_buf:, compressed:, flags:, crc: Zlib.crc32(raw) & 0xffffffff,
            comp_size: compressed.bytesize, raw_size: raw.bytesize
          }
        end

        def deflate_raw(raw)
          deflater = Zlib::Deflate.new(Zlib::DEFAULT_COMPRESSION, -Zlib::MAX_WBITS)
          deflater.deflate(raw, Zlib::FINISH).b
        ensure
          deflater&.close
        end

        def local_header(meta)
          [
            SIG_LOCAL, VERSION_NEEDED, meta[:flags], METHOD_DEFLATE, 0, 0,
            meta[:crc], meta[:comp_size], meta[:raw_size], meta[:name_buf].bytesize, 0
          ].pack('VvvvvvVVVvv')
        end

        def central_header(meta, offset)
          [
            SIG_CENTRAL, VERSION_MADE_BY, VERSION_NEEDED, meta[:flags], METHOD_DEFLATE,
            0, 0, meta[:crc], meta[:comp_size], meta[:raw_size],
            meta[:name_buf].bytesize, 0, 0, 0, 0, 0, offset
          ].pack('VvvvvvvVVVvvvvvVV')
        end

        def finish_archive(local_chunks, central_chunks, count)
          local_data = local_chunks.join.b
          central_dir = central_chunks.join.b
          eocd = [
            SIG_EOCD, 0, 0, count, count, central_dir.bytesize, local_data.bytesize, 0
          ].pack('VvvvvVVv')
          (local_data + central_dir + eocd).b
        end
      end
    end
  end
end
