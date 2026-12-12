# frozen_string_literal: true

require 'digest'
require 'zlib'

module Molecule
  module Utilities
    module WalletPass
      # Minimal STORE-method PKZIP builder matching PKZIP APPNOTE 4.5.
      module Zip
        SIG_LOCAL_FILE = 0x04034b50
        SIG_CENTRAL_DIR = 0x02014b50
        SIG_END_OF_CENTRAL_DIR = 0x06054b50
        COMPRESSION_STORE = 0
        VERSION_NEEDED = 20
        VERSION_MADE_BY = 0x031e

        module_function

        def build_zip_buffer(entries)
          local_chunks = []
          central_chunks = []
          offset = 0
          entries.each do |entry|
            offset = append_entry(entry, offset, local_chunks, central_chunks)
          end
          pack_archive(local_chunks, central_chunks, entries.length)
        end

        def crc32(data)
          Zlib.crc32(data.to_s.b) & 0xffffffff
        end

        def sha1_hex(data)
          Digest::SHA1.hexdigest(data.to_s.b)
        end

        def append_entry(entry, offset, local_chunks, central_chunks)
          meta = entry_meta(entry)
          local_header = build_local_header(meta)
          local_chunks.push(local_header, meta[:name_buf], meta[:bytes])
          central_chunks.push(build_central_header(meta, offset), meta[:name_buf])
          offset + local_header.bytesize + meta[:name_buf].bytesize + meta[:size]
        end

        def entry_meta(entry)
          name = (entry[:name] || entry['name']).to_s
          name_buf = name.encode(Encoding::UTF_8).b
          bytes = (entry[:data] || entry['data']).to_s.b
          flags = name_buf.bytesize == name.length ? 0 : 0x0800
          { name_buf:, bytes:, flags:, crc: crc32(bytes), size: bytes.bytesize }
        end

        def build_local_header(meta)
          [
            SIG_LOCAL_FILE, VERSION_NEEDED, meta[:flags], COMPRESSION_STORE,
            0, 0, meta[:crc], meta[:size], meta[:size], meta[:name_buf].bytesize, 0
          ].pack('VvvvvvVVVvv')
        end

        def build_central_header(meta, offset)
          [
            SIG_CENTRAL_DIR, VERSION_MADE_BY, VERSION_NEEDED, meta[:flags],
            COMPRESSION_STORE, 0, 0, meta[:crc], meta[:size], meta[:size],
            meta[:name_buf].bytesize, 0, 0, 0, 0, 0, offset
          ].pack('VvvvvvvVVVvvvvvVV')
        end

        def pack_archive(local_chunks, central_chunks, count)
          local_data = local_chunks.join.b
          central_dir = central_chunks.join.b
          eocd = [
            SIG_END_OF_CENTRAL_DIR, 0, 0, count, count,
            central_dir.bytesize, local_data.bytesize, 0
          ].pack('VvvvvVVv')
          (local_data + central_dir + eocd).b
        end
      end
    end
  end
end
