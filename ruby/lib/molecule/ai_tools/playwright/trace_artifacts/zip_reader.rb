# frozen_string_literal: true

require 'json'
require 'zlib'

module Molecule
  module Core
    module AiTools
      module Playwright
        module TraceArtifacts
          # Dependency-free ZIP central-directory and NDJSON reader using Ruby stdlib Zlib.
          module ZipReader
            EOCD_SIG = 0x06054b50
            CD_SIG = 0x02014b50
            LFH_SIG = 0x04034b50
            MAX_EOCD_SCAN = 66_000

            module_function

            def zip_entries(bytes)
              buf = bytes.b
              eocd = find_eocd(buf)
              return [] if eocd.negative?

              count = buf.byteslice(eocd + 10, 2).unpack1('v')
              offset = buf.byteslice(eocd + 16, 4).unpack1('V')
              parse_central_directory(buf, count, offset)
            end

            def find_eocd(buf)
              return -1 if buf.bytesize < 22

              floor = [0, buf.bytesize - MAX_EOCD_SCAN].max
              (buf.bytesize - 22).downto(floor) do |idx|
                return idx if buf.byteslice(idx, 4).unpack1('V') == EOCD_SIG
              end
              -1
            end

            def parse_central_directory(buf, count, start_offset)
              out = []
              pos = start_offset
              count.times do
                entry, pos = read_cd_entry(buf, pos)
                break if entry.nil?

                out << entry
              end
              out
            end

            def read_cd_entry(buf, pos)
              return [nil, pos] unless valid_header?(buf, pos, 46, CD_SIG)

              name_len, extra_len, comment_len = buf.byteslice(pos + 28, 6).unpack('vvv')
              [build_cd_entry(buf, pos, name_len), pos + 46 + name_len + extra_len + comment_len]
            end

            def build_cd_entry(buf, pos, name_len)
              {
                name: buf.byteslice(pos + 46, name_len).force_encoding(Encoding::UTF_8),
                method: buf.byteslice(pos + 10, 2).unpack1('v'),
                size: buf.byteslice(pos + 20, 4).unpack1('V'),
                at: buf.byteslice(pos + 42, 4).unpack1('V')
              }
            end

            def zip_data(bytes, entry)
              buf = bytes.b
              pos = entry[:at]
              return nil unless valid_header?(buf, pos, 30, LFH_SIG)

              name_len, extra_len = buf.byteslice(pos + 26, 4).unpack('vv')
              raw = buf.byteslice(pos + 30 + name_len + extra_len, entry[:size])
              inflate_entry(raw, entry[:method])
            end

            def valid_header?(buf, pos, min_len, signature)
              pos + min_len <= buf.bytesize && buf.byteslice(pos, 4).unpack1('V') == signature
            end

            def inflate_entry(raw, method)
              return raw if method.zero?
              return nil unless method == 8

              inflater = Zlib::Inflate.new(-Zlib::MAX_WBITS)
              inflater.inflate(raw)
            rescue Zlib::Error
              nil
            ensure
              inflater&.close
            end

            def ndjson(bytes)
              return [] if bytes.nil?

              bytes.dup.force_encoding(Encoding::UTF_8).split("\n").filter_map do |line|
                next if line.empty?

                parse_ndjson_line(line)
              end
            end

            def parse_ndjson_line(line)
              JSON.parse(line)
            rescue JSON::ParserError
              nil
            end
          end
        end
      end
    end
  end
end
