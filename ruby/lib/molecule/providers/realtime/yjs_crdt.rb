# frozen_string_literal: true

require 'securerandom'

module Molecule
  module Providers
    module Realtime
      # Minimal lib0 binary reader/writer matching Yjs v1 and y-protocols wire formats.
      module Lib0
        # Byte-stream encoder supporting varUint, varInt, varString, varBytes, and lib0 Any.
        class Encoder
          SCALAR_TAGS = { nil => 126, false => 121, true => 120 }.freeze

          def initialize = @buf = String.new(encoding: Encoding::ASCII_8BIT)
          def bytes = @buf

          def write_byte(val)
            @buf << (val & 0xFF).chr
          end

          def write_bytes(raw)
            @buf << raw.to_s.b
          end

          def write_var_uint(num)
            n = num.to_i
            while n > 0x7F
              write_byte(0x80 | (n & 0x7F))
              n >>= 7
            end
            write_byte(n & 0x7F)
          end

          def write_var_int(num)
            n = num.to_i
            neg = n.negative?
            n = -n if neg
            write_byte((n > 0x3F ? 0x80 : 0) | (neg ? 0x40 : 0) | (n & 0x3F))
            n >>= 6
            write_var_uint(n) if n.positive?
          end

          def write_var_string(str)
            raw = str.to_s.encode(Encoding::UTF_8).b
            write_var_uint(raw.bytesize)
            write_bytes(raw)
          end

          def write_var_bytes(raw)
            bin = raw.to_s.b
            write_var_uint(bin.bytesize)
            write_bytes(bin)
          end

          def write_any(val)
            return write_byte(SCALAR_TAGS[val]) if SCALAR_TAGS.key?(val)

            write_typed_any(val)
          end

          private

          def write_typed_any(val)
            case val
            when Integer then write_any_int(val)
            when Float then write_any_float(val)
            when String then write_any_string(val)
            when Array then write_any_array(val)
            when Hash then write_any_hash(val)
            else write_byte(127)
            end
          end

          def write_any_int(val)
            write_byte(125)
            write_var_int(val)
          end

          def write_any_float(val)
            write_byte(123)
            write_bytes([val].pack('G'))
          end

          def write_any_string(val)
            if val.encoding == Encoding::ASCII_8BIT
              write_byte(116)
              write_var_bytes(val)
            else
              write_byte(119)
              write_var_string(val)
            end
          end

          def write_any_array(val)
            write_byte(117)
            write_var_uint(val.length)
            val.each { |item| write_any(item) }
          end

          def write_any_hash(val)
            write_byte(118)
            write_var_uint(val.length)
            val.each do |k, v|
              write_var_string(k.to_s)
              write_any(v)
            end
          end
        end

        # Byte-stream decoder matching Lib0::Encoder.
        class Decoder
          PRIMITIVE_CONSTS = { 127 => nil, 126 => nil, 121 => false, 120 => true }.freeze

          attr_reader :pos

          def initialize(data)
            @buf = data.to_s.b
            @pos = 0
          end

          def slice(start_pos, end_pos = @pos) = @buf.byteslice(start_pos, end_pos - start_pos)

          def read_byte
            raise 'Unexpected end of lib0 stream' if @pos >= @buf.bytesize

            byte = @buf.getbyte(@pos)
            @pos += 1
            byte
          end

          def read_bytes(len)
            raise 'Unexpected end of lib0 stream' if @pos + len > @buf.bytesize

            out = @buf.byteslice(@pos, len)
            @pos += len
            out
          end

          def read_var_uint
            num = 0
            shift = 0
            loop do
              byte = read_byte
              num |= (byte & 0x7F) << shift
              return num if byte.nobits?(0x80)

              shift += 7
            end
          end

          def read_var_int
            byte = read_byte
            neg = !byte.nobits?(0x40)
            num = byte & 0x3F
            num = read_var_int_tail(num) unless byte.nobits?(0x80)
            neg ? -num : num
          end

          def read_var_bytes = read_bytes(read_var_uint)
          def read_var_string = read_var_bytes.force_encoding(Encoding::UTF_8)

          def read_any
            tag = read_byte
            return PRIMITIVE_CONSTS[tag] if PRIMITIVE_CONSTS.key?(tag)
            return decode_numeric_any(tag) if [125, 124, 123, 122].include?(tag)

            decode_composite_any(tag)
          end

          private

          def read_var_int_tail(num)
            shift = 6
            loop do
              byte = read_byte
              num |= (byte & 0x7F) << shift
              return num if byte.nobits?(0x80)

              shift += 7
            end
          end

          def decode_numeric_any(tag)
            case tag
            when 125 then read_var_int
            when 124 then read_bytes(4).unpack1('g')
            when 123 then read_bytes(8).unpack1('G')
            when 122 then read_bytes(8).unpack1('q>')
            end
          end

          def decode_composite_any(tag)
            case tag
            when 119 then read_var_string
            when 118 then Array.new(read_var_uint) { [read_var_string, read_any] }.to_h
            when 117 then Array.new(read_var_uint) { read_any }
            when 116 then read_var_bytes
            else raise "Unknown lib0 any tag: #{tag}"
            end
          end
        end
      end

      # Yjs v1 binary update decoder supporting all item content tags and delete sets.
      module YjsDecoder
        module_function

        def decode_update(bytes)
          dec = Lib0::Decoder.new(bytes)
          structs = read_clients(dec)
          deletes = read_delete_set(dec)
          { structs:, deletes: }
        end

        def read_clients(dec)
          num_clients = dec.read_var_uint
          clients = {}
          num_clients.times { read_client_batch(dec, clients) }
          clients
        end

        def read_client_batch(dec, clients)
          count = dec.read_var_uint
          client_id = dec.read_var_uint
          clock = dec.read_var_uint
          list = (clients[client_id] ||= [])
          count.times do
            item = read_struct(dec, client_id, clock)
            list << item
            clock += item[:len]
          end
        end

        def read_struct(dec, client_id, clock)
          start = dec.pos
          info = dec.read_byte
          tag = info & 0x1F
          len = [0, 10].include?(tag) ? dec.read_var_uint : read_item_body(dec, info, tag)
          { client: client_id, clock:, len:, raw: dec.slice(start), tag: }
        end

        def read_item_body(dec, info, tag)
          cant_copy = info.nobits?(0xC0)
          2.times { dec.read_var_uint } unless info.nobits?(0x80)
          2.times { dec.read_var_uint } unless info.nobits?(0x40)
          read_parent_info(dec, info) if cant_copy
          read_content_len(dec, tag)
        end

        def read_parent_info(dec, info)
          parent_info = dec.read_var_uint
          parent_info == 1 ? dec.read_var_string : 2.times { dec.read_var_uint }
          dec.read_var_string unless info.nobits?(0x20)
        end

        def read_content_len(dec, tag)
          return read_scalar_content(dec, tag) if (1..5).cover?(tag)
          return read_structured_content(dec, tag) if (6..9).cover?(tag)

          raise "Unknown Yjs content tag: #{tag}"
        end

        def read_scalar_content(dec, tag)
          case tag
          when 1 then dec.read_var_uint
          when 2 then read_json_array_content(dec)
          when 3 then consume_unit { dec.read_var_bytes }
          when 4 then dec.read_var_string.encode(Encoding::UTF_16LE).bytesize / 2
          when 5 then consume_unit { dec.read_var_string }
          end
        end

        def read_json_array_content(dec)
          len = dec.read_var_uint
          len.times { dec.read_var_string }
          len
        end

        def consume_unit
          yield
          1
        end

        def read_structured_content(dec, tag)
          case tag
          when 6 then read_format_content(dec)
          when 7 then read_type_content(dec)
          when 8 then dec.read_var_uint.tap { |n| n.times { dec.read_any } }
          when 9 then read_doc_content(dec)
          end
        end

        def read_format_content(dec)
          2.times { dec.read_var_string }
          1
        end

        def read_doc_content(dec)
          dec.read_var_string
          dec.read_any
          1
        end

        def read_type_content(dec)
          type_ref = dec.read_var_uint
          dec.read_var_string if [3, 4].include?(type_ref)
          1
        end

        def read_delete_set(dec)
          num_clients = dec.read_var_uint
          ds = {}
          num_clients.times do
            client_id = dec.read_var_uint
            count = dec.read_var_uint
            ds[client_id] = Array.new(count) { [dec.read_var_uint, dec.read_var_uint] }
          end
          ds
        end
      end

      # Yjs v1 binary update encoder and interval merger.
      module YjsCodec
        module_function

        def decode_update(bytes) = YjsDecoder.decode_update(bytes)

        def encode_state(structs_by_client, deletes_by_client)
          enc = Lib0::Encoder.new
          write_clients(enc, structs_by_client)
          write_delete_set(enc, deletes_by_client)
          enc.bytes
        end

        def write_clients(enc, structs_by_client)
          active = structs_by_client.reject { |_, list| list.empty? }
          enc.write_var_uint(active.size)
          active.keys.sort.reverse_each { |cid| write_client_structs(enc, cid, active[cid]) }
        end

        def write_client_structs(enc, client_id, structs)
          ordered = structs.sort_by { |s| s[:clock] }
          emitted = build_contiguous_chunks(ordered)
          enc.write_var_uint(emitted.length)
          enc.write_var_uint(client_id)
          enc.write_var_uint(ordered.first[:clock])
          emitted.each { |raw| enc.write_bytes(raw) }
        end

        def build_contiguous_chunks(ordered)
          chunks = []
          expected_clock = ordered.first[:clock]
          ordered.each do |item|
            chunks << skip_struct(item[:clock] - expected_clock) if item[:clock] > expected_clock
            chunks << item[:raw]
            expected_clock = item[:clock] + item[:len]
          end
          chunks
        end

        def skip_struct(gap)
          e = Lib0::Encoder.new
          e.write_byte(10)
          e.write_var_uint(gap)
          e.bytes
        end

        def write_delete_set(enc, deletes_by_client)
          active = deletes_by_client.reject { |_, list| list.empty? }
          enc.write_var_uint(active.size)
          active.keys.sort.reverse_each do |cid|
            merged = merge_intervals(active[cid])
            enc.write_var_uint(cid)
            enc.write_var_uint(merged.length)
            merged.each { |clock, len| enc.write_var_uint(clock) || enc.write_var_uint(len) }
          end
        end

        def merge_intervals(intervals)
          intervals.sort_by(&:first).each_with_object([]) do |(clock, len), acc|
            append_interval(acc, clock, len)
          end
        end

        def append_interval(acc, clock, len)
          prev = acc.last
          return acc << [clock, len] if prev.nil? || clock > prev[0] + prev[1]

          prev[1] = [prev[0] + prev[1], clock + len].max - prev[0]
        end
      end

      # Minimal Y.Map facade over a YDoc that emits real Yjs v1 ContentAny structs.
      class YMap
        def initialize(doc, name)
          @doc = doc
          @name = name
        end

        def set(key, value)
          enc = Lib0::Encoder.new
          enc.write_byte(0x28) # hasParentSub + ContentAny(8)
          enc.write_var_uint(1)
          enc.write_var_string(@name)
          enc.write_var_string(key.to_s)
          enc.write_var_uint(1)
          enc.write_any(value)
          @doc.append_local_struct(enc.bytes, 1)
          value
        end
      end

      # Minimal Y.Text facade over a YDoc that emits real Yjs v1 ContentString structs.
      class YText
        def initialize(doc, name)
          @doc = doc
          @name = name
        end

        def insert(_index, str)
          enc = Lib0::Encoder.new
          enc.write_byte(0x04) # ContentString(4)
          enc.write_var_uint(1)
          enc.write_var_string(@name)
          enc.write_var_string(str.to_s)
          len = str.to_s.encode(Encoding::UTF_16LE).bytesize / 2
          @doc.append_local_struct(enc.bytes, len)
          str
        end
      end

      # Pure-Ruby Yjs v1 CRDT document supporting binary update merge and snapshot encoding.
      class YDoc
        attr_reader :client_id

        def initialize(client_id: SecureRandom.random_number(2**31))
          @client_id = client_id
          @structs = {}
          @deletes = {}
          @destroyed = false
        end

        def destroyed? = @destroyed
        def get_map(name) = YMap.new(self, name)
        def get_text(name) = YText.new(self, name)

        def apply_update(update, _origin = nil)
          decoded = YjsCodec.decode_update(update)
          merge_structs(decoded[:structs])
          merge_deletes(decoded[:deletes])
          nil
        end

        def encode_state_as_update = YjsCodec.encode_state(@structs, @deletes)

        def append_local_struct(raw, len)
          list = (@structs[@client_id] ||= [])
          clock = list.empty? ? 0 : list.map { |s| s[:clock] + s[:len] }.max
          list << { client: @client_id, clock:, len:, raw:, tag: raw.getbyte(0) & 0x1F }
        end

        def destroy
          @destroyed = true
          @structs.clear
          @deletes.clear
          nil
        end

        private

        def merge_structs(incoming)
          incoming.each do |cid, items|
            existing = (@structs[cid] ||= [])
            items.each do |item|
              next if item[:tag] == 10 || covered?(existing, item[:clock])

              existing << item
            end
          end
        end

        def covered?(existing, clock)
          existing.any? { |s| clock >= s[:clock] && clock < s[:clock] + s[:len] }
        end

        def merge_deletes(incoming)
          incoming.each do |cid, ranges|
            merged = YjsCodec.merge_intervals((@deletes[cid] || []) + ranges)
            @deletes[cid] = merged
          end
        end
      end
    end
  end
end
