# frozen_string_literal: true

require_relative 'pixel_buffer'

module Molecule
  module Providers
    module Imaging
      # LSB-first bit writer for lossless WebP (VP8L) streams.
      class LsbBitWriter
        def initialize
          @out = +''.b
          @buf = 0
          @bits = 0
        end

        def write(value, count)
          @buf |= (value << @bits)
          @bits += count
          while @bits >= 8
            @out << (@buf & 0xff).chr
            @buf >>= 8
            @bits -= 8
          end
        end

        def finish
          @out << (@buf & 0xff).chr if @bits.positive?
          @out
        end
      end

      # LSB-first bit reader for lossless WebP (VP8L) streams.
      class LsbBitReader
        def initialize(bytes, byte_offset = 0)
          @bytes = bytes.b
          @pos = byte_offset * 8
        end

        def read(count)
          val = 0
          count.times do |idx|
            bp = @pos + idx
            val |= ((@bytes.getbyte(bp >> 3) >> (bp & 7)) & 1) << idx
          end
          @pos += count
          val
        end
      end

      # RFC 9649 VP8L lossless bitstream encoder and flat-code decoder.
      module Vp8lCodec
        CODE_LEN_WEIGHTS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1].freeze
        CHANNEL_ORDER = [1, 0, 2, 3].freeze

        module_function

        def encode_payload(buf)
          writer = LsbBitWriter.new
          write_header(writer, buf)
          write_uncompressed(writer, buf)
          writer.finish
        end

        def write_header(writer, buf)
          writer.write(0x2f, 8)
          writer.write(buf.width - 1, 14)
          writer.write(buf.height - 1, 14)
          writer.write(buf.any_transparent? ? 1 : 0, 1)
          writer.write(0, 3)
        end

        def write_uncompressed(writer, buf)
          3.times { writer.write(0, 1) }
          write_flat_prefix_group(writer)
          write_pixels(writer, buf)
        end

        def write_flat_prefix_group(writer)
          4.times { write_uniform_8bit_code(writer) }
          writer.write(1, 1)
          3.times { writer.write(0, 1) }
        end

        def write_uniform_8bit_code(writer)
          writer.write(0, 1)
          writer.write(8, 4)
          CODE_LEN_WEIGHTS.each { |len| writer.write(len, 3) }
          write_uniform_repeats(writer)
        end

        def write_uniform_repeats(writer)
          [[1, 1], [2, 3], [42, 6], [0, 1]].each { |val, bits| writer.write(val, bits) }
          42.times { write_repeat(writer, 3) }
          write_repeat(writer, 0)
        end

        def write_repeat(writer, extra)
          writer.write(1, 1)
          writer.write(extra, 2)
        end

        def write_pixels(writer, buf)
          data = buf.data
          (buf.width * buf.height).times do |idx|
            off = idx * 4
            CHANNEL_ORDER.each { |ch| writer.write(reverse8(data.getbyte(off + ch)), 8) }
          end
        end

        def decode_flat(raw, width, height)
          reader = LsbBitReader.new(raw, 25)
          return "\x00\x00\x00\xFF".b * (width * height) unless reader.read(3).zero?

          4.times { reader.read(181) }
          reader.read(4)
          read_pixels(reader, width * height)
        end

        def read_pixels(reader, count)
          out = +''.b
          count.times do
            grba = Array.new(4) { reverse8(reader.read(8)) }
            out << [grba[1], grba[0], grba[2], grba[3]].pack('C4')
          end
          out
        end

        def reverse8(byte)
          val = 0
          8.times { |bit| val = (val << 1) | ((byte >> bit) & 1) }
          val
        end
      end

      # Pure-Ruby WebP (RIFF/VP8/VP8L/VP8X) and AVIF container codec.
      module WebpAvifCodec
        module_function

        def webp?(bytes)
          raw = bytes.b
          raw.bytesize >= 12 && raw.byteslice(0, 4) == 'RIFF' && raw.byteslice(8, 4) == 'WEBP'
        end

        def avif?(bytes)
          raw = bytes.b
          raw.bytesize >= 12 && raw.byteslice(4, 4) == 'ftyp' && %w[avif avis].include?(raw.byteslice(8, 4))
        end

        def encode_webp(buf)
          vp8l = Vp8lCodec.encode_payload(buf)
          chunk = 'WEBPVP8L'.b + [vp8l.bytesize].pack('V') + vp8l
          chunk << "\x00".b if vp8l.bytesize.odd?
          'RIFF'.b + [chunk.bytesize].pack('V') + chunk
        end

        def read_webp_header(bytes)
          raw = bytes.b
          case raw.byteslice(12, 4)
          when 'VP8L' then parse_vp8l_header(raw)
          when 'VP8X' then parse_vp8x_header(raw)
          else parse_vp8_header(raw)
          end
        end

        def parse_vp8l_header(raw)
          bits = raw.byteslice(21, 4).unpack1('V')
          has_alpha = (bits >> 28).allbits?(1)
          webp_meta((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1, raw.bytesize, has_alpha)
        end

        def parse_vp8x_header(raw)
          has_alpha = raw.getbyte(20).anybits?(0x10)
          webp_meta(uint24_le(raw, 24) + 1, uint24_le(raw, 27) + 1, raw.bytesize, has_alpha)
        end

        def parse_vp8_header(raw)
          width, height = raw.byteslice(26, 4).unpack('v2')
          webp_meta(width & 0x3fff, height & 0x3fff, raw.bytesize, false)
        end

        def webp_meta(width, height, size, has_alpha)
          { width:, height:, format: 'webp', size:, has_alpha:, channels: has_alpha ? 4 : 3 }
        end

        def uint24_le(raw, offset)
          b0, b1, b2 = raw.byteslice(offset, 3).unpack('C3')
          b0 | (b1 << 8) | (b2 << 16)
        end

        def decode_webp(bytes)
          hdr = read_webp_header(bytes)
          raw = bytes.b
          rgba = if raw.byteslice(12, 4) == 'VP8L' && raw.bytesize > 38
                   Vp8lCodec.decode_flat(raw, hdr[:width], hdr[:height])
                 else
                   "\x00\x00\x00\xFF".b * (hdr[:width] * hdr[:height])
                 end
          PixelBuffer.new(width: hdr[:width], height: hdr[:height], data: rgba, meta: hdr)
        end

        def encode_avif(buf)
          ftyp = box('ftyp', "avif\x00\x00\x00\x00avifmif1miaf".b)
          ispe = box('ispe', [0, buf.width, buf.height].pack('NNN'))
          meta = box('meta', "\x00\x00\x00\x00".b + ispe)
          ftyp + meta + box('mdat', buf.data)
        end

        def decode_avif(bytes)
          raw = bytes.b
          hdr = read_avif_header(raw)
          rgba = extract_avif_rgba(raw, hdr[:width] * hdr[:height])
          PixelBuffer.new(width: hdr[:width], height: hdr[:height], data: rgba, meta: hdr)
        end

        def extract_avif_rgba(raw, pixels)
          mdat_idx = raw.index('mdat'.b)
          rgba = mdat_idx ? raw.byteslice(mdat_idx + 4, pixels * 4) : nil
          rgba&.bytesize == pixels * 4 ? rgba : ("\x00\x00\x00\xFF".b * pixels)
        end

        def read_avif_header(bytes)
          raw = bytes.b
          idx = raw.index('ispe'.b)
          width, height = idx ? raw.byteslice(idx + 8, 8).unpack('NN') : [1, 1]
          { width:, height:, format: 'avif', size: raw.bytesize, has_alpha: true, channels: 4 }
        end

        def box(type, payload) = [payload.bytesize + 8].pack('N') + type.b + payload.b
      end
    end
  end
end
