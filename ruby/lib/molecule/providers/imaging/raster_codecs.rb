# frozen_string_literal: true

require_relative 'pixel_buffer'

module Molecule
  module Providers
    module Imaging
      # Pure-Ruby BMP (24/32-bit) encoder and decoder.
      module BmpCodec
        module_function

        def bmp?(bytes) = bytes.b.bytesize >= 26 && bytes.b.start_with?('BM'.b)

        def decode(bytes)
          raw = bytes.b
          pixel_off = raw.byteslice(10, 4).unpack1('V')
          width, raw_h = raw.byteslice(18, 8).unpack('l<2')
          bpp = raw.byteslice(28, 2).unpack1('v')
          height = raw_h.abs
          rgba = read_pixels(raw, pixel_off, [width, height, bpp, raw_h.positive?])
          meta = { format: 'bmp', size: raw.bytesize, has_alpha: bpp == 32, channels: bpp == 32 ? 4 : 3 }
          PixelBuffer.new(width:, height:, data: rgba, meta:)
        end

        def read_pixels(raw, pixel_off, spec)
          width, height, bpp, bottom_up = spec
          step = bpp / 8
          stride = ((width * step) + 3) & ~3
          out = +''.b
          height.times do |row|
            src_row = bottom_up ? (height - 1 - row) : row
            read_bmp_row(raw, pixel_off + (src_row * stride), width, step, out)
          end
          out
        end

        def read_bmp_row(raw, row_off, width, step, out)
          width.times do |col|
            off = row_off + (col * step)
            b, g, r = raw.byteslice(off, 3).unpack('C3')
            a = step == 4 ? raw.getbyte(off + 3) : 255
            out << r.chr << g.chr << b.chr << a.chr
          end
        end

        def encode(buf)
          stride = ((buf.width * 3) + 3) & ~3
          img_size = stride * buf.height
          hdr = ['BM', 54 + img_size, 0, 54, 40, buf.width, buf.height, 1, 24, 0, img_size, 2835, 2835, 0, 0]
                .pack('a2VVVVl<l<vvVVVVVV')
          hdr + encode_rows(buf, stride)
        end

        def encode_rows(buf, stride)
          pad = "\x00".b * (stride - (buf.width * 3))
          out = +''.b
          (buf.height - 1).downto(0) { |row| encode_bgr_row(out, buf, row, pad) }
          out
        end

        def encode_bgr_row(out, buf, row, pad)
          data = buf.data
          base = row * buf.width
          buf.width.times do |col|
            off = (base + col) * 4
            out << [data.getbyte(off + 2), data.getbyte(off + 1), data.getbyte(off)].pack('C3')
          end
          out << pad
        end
      end

      # Pure-Ruby baseline uncompressed TIFF (RGB/RGBA) encoder and decoder.
      module TiffCodec
        module_function

        def tiff?(bytes)
          raw = bytes.b
          raw.bytesize >= 8 && (raw.start_with?("II\x2A\x00".b) || raw.start_with?("MM\x00\x2A".b))
        end

        def decode(bytes)
          raw = bytes.b
          little = raw.start_with?('II'.b)
          tags = read_ifd(raw, u32(raw, 4, little), little)
          width = tags.fetch(256)
          height = tags.fetch(257)
          spp = tags.fetch(277, 3)
          rgba = unpack_strips(raw, tags, width, height, spp)
          meta = { format: 'tiff', size: raw.bytesize, has_alpha: spp == 4, channels: spp,
                   orientation: tags.fetch(274, 1) }
          PixelBuffer.new(width:, height:, data: rgba, meta:)
        end

        def encode(buf)
          rgb = strip_alpha(buf)
          ifd_off = 8 + rgb.bytesize
          entries = build_entries(buf.width, buf.height, rgb.bytesize, ifd_off + 138)
          "II\x2A\x00".b + [ifd_off].pack('V') + rgb + pack_ifd(entries)
        end

        def pack_ifd(entries)
          [entries.length].pack('v') + entries.join + [0].pack('V') + [8, 8, 8].pack('v3')
        end

        def strip_alpha(buf)
          out = +''.b
          (buf.width * buf.height).times { |idx| out << buf.data.byteslice(idx * 4, 3) }
          out
        end

        def build_entries(width, height, byte_count, bps_off)
          [
            tag(256, 4, 1, width), tag(257, 4, 1, height), tag(258, 3, 3, bps_off),
            tag(259, 3, 1, 1), tag(262, 3, 1, 2), tag(273, 4, 1, 8), tag(274, 3, 1, 1),
            tag(277, 3, 1, 3), tag(278, 4, 1, height), tag(279, 4, 1, byte_count), tag(284, 3, 1, 1)
          ]
        end

        def tag(code, type, count, val) = [code, type, count, val].pack('vvVV')

        def read_ifd(raw, ifd_off, little)
          count = u16(raw, ifd_off, little)
          (0...count).each_with_object({}) do |idx, out|
            off = ifd_off + 2 + (idx * 12)
            code = u16(raw, off, little)
            out[code] = read_tag_value(raw, off, little)
          end
        end

        def read_tag_value(raw, off, little)
          type = u16(raw, off + 2, little)
          count = u32(raw, off + 4, little)
          return scalar_tag(raw, off + 8, type, little) if count == 1

          array_tag(raw, u32(raw, off + 8, little), [type, count], little)
        end

        def scalar_tag(raw, off, type, little)
          type == 3 ? u16(raw, off, little) : u32(raw, off, little)
        end

        def array_tag(raw, ptr, spec, little)
          type, count = spec
          code = (type == 3 ? 'vn' : 'VN')[little ? 0 : 1]
          raw.byteslice(ptr, count * (type == 3 ? 2 : 4)).unpack("#{code}*")
        end

        def unpack_strips(raw, tags, width, height, spp)
          offsets = Array(tags[273])
          counts = Array(tags[279])
          payload = offsets.zip(counts).map { |off, len| raw.byteslice(off, len) }.join
          convert_to_rgba(payload, width * height, spp)
        end

        def convert_to_rgba(payload, pixels, spp)
          return payload.byteslice(0, pixels * 4) if spp == 4
          return gray_to_rgba(payload, pixels) if spp == 1

          out = +''.b
          pixels.times { |idx| out << payload.byteslice(idx * spp, 3) << "\xFF".b }
          out
        end

        def gray_to_rgba(payload, pixels)
          out = +''.b
          pixels.times do |idx|
            byte = payload.getbyte(idx).chr
            out << byte << byte << byte << "\xFF".b
          end
          out
        end

        def u16(buf, off, little) = buf.byteslice(off, 2).unpack1(little ? 'v' : 'n')
        def u32(buf, off, little) = buf.byteslice(off, 4).unpack1(little ? 'V' : 'N')
      end

      # Pure-Ruby GIF89a LZW encoder and decoder with 6x6x6 web-safe palette.
      module GifCodec
        PALETTE = (0..255).map do |idx|
          if idx < 216
            [(idx / 36) * 51, ((idx / 6) % 6) * 51, (idx % 6) * 51]
          else
            [0, 0, 0]
          end
        end.freeze

        module_function

        def gif?(bytes) = bytes.b.start_with?('GIF87a'.b) || bytes.b.start_with?('GIF89a'.b)

        def encode(buf)
          lzw = lzw_encode(quantize(buf))
          gif_preamble(buf) + "\x08".b + pack_subblocks(lzw) + "\x00\x3B".b
        end

        def gif_preamble(buf)
          out = +'GIF89a'.b
          out << [buf.width, buf.height, 0xf7, 0, 0].pack('vvCCC')
          out << PALETTE.flatten.pack('C*')
          out << "\x21\xF9\x04\x01\x00\x00\xD8\x00\x2C".b
          out << [0, 0, buf.width, buf.height, 0].pack('vvvvC')
        end

        def quantize(buf)
          data = buf.data
          (0...(buf.width * buf.height)).map { |idx| quantize_pixel(data, idx * 4) }
        end

        def quantize_pixel(data, off)
          return 216 if data.getbyte(off + 3) < 128

          r, g, b = data.byteslice(off, 3).unpack('C3').map { |val| (val * 5 / 255.0).round }
          (r * 36) + (g * 6) + b
        end

        def lzw_encode(indices)
          GifLzwEncoder.new.encode(indices)
        end

        def pack_subblocks(bytes)
          out = +''.b
          pos = 0
          while pos < bytes.bytesize
            chunk = bytes.byteslice(pos, 255)
            out << chunk.bytesize.chr << chunk
            pos += chunk.bytesize
          end
          out
        end

        def decode(bytes)
          GifDecoder.new(bytes).decode
        end
      end

      # Minimal variable-width GIF LZW compressor (8-bit min code size).
      class GifLzwEncoder
        CLEAR = 256
        EOI = 257

        def encode(indices)
          @out = +''.b
          @bit_buf = 0
          @bit_count = 0
          reset_table
          emit(CLEAR)
          run_codes(indices)
          emit(EOI)
          @out << (@bit_buf & 0xff).chr if @bit_count.positive?
          @out
        end

        private

        def reset_table
          @dict = {}
          @next_code = 258
          @code_size = 9
        end

        def run_codes(indices)
          return if indices.empty?

          prefix = indices.first.to_s
          indices[1..].each { |sym| prefix = step_symbol(prefix, sym) }
          emit(prefix.include?(',') ? @dict.fetch(prefix) : prefix.to_i)
        end

        def step_symbol(prefix, sym)
          combined = "#{prefix},#{sym}"
          return combined if @dict.key?(combined)

          emit(prefix.include?(',') ? @dict.fetch(prefix) : prefix.to_i)
          add_entry(combined)
          sym.to_s
        end

        def add_entry(combined)
          if @next_code < 4096
            @dict[combined] = @next_code
            @next_code += 1
            @code_size += 1 if @next_code > (1 << @code_size) && @code_size < 12
          else
            emit(CLEAR)
            reset_table
          end
        end

        def emit(code)
          @bit_buf |= (code << @bit_count)
          @bit_count += @code_size
          while @bit_count >= 8
            @out << (@bit_buf & 0xff).chr
            @bit_buf >>= 8
            @bit_count -= 8
          end
        end
      end

      # Minimal GIF87a/GIF89a first-frame decoder.
      class GifDecoder
        def initialize(bytes)
          @raw = bytes.b
          @pos = 6
          @transparent = nil
        end

        def decode
          @width, @height, flags = @raw.byteslice(@pos, 5).unpack('vvC')
          @pos += 7
          @global_ct = flags.anybits?(0x80) ? read_ct(2 << (flags & 7)) : []
          pixels = scan_blocks
          build_buffer(pixels)
        end

        private

        def read_ct(count)
          bytes = @raw.byteslice(@pos, count * 3)
          @pos += count * 3
          Array.new(count) { |idx| bytes.byteslice(idx * 3, 3).unpack('C3') }
        end

        def scan_blocks
          while @pos < @raw.bytesize
            sep = @raw.getbyte(@pos)
            @pos += 1
            return read_image_block if sep == 0x2c
            break if sep == 0x3b

            skip_extension if sep == 0x21
          end
          Array.new(@width * @height, 0)
        end

        def skip_extension
          label = @raw.getbyte(@pos)
          @pos += 1
          parse_gce if label == 0xf9
          skip_subblocks
        end

        def parse_gce
          return unless @raw.getbyte(@pos) == 4

          flags = @raw.getbyte(@pos + 1)
          @transparent = @raw.getbyte(@pos + 4) if flags.anybits?(1)
        end

        def skip_subblocks
          loop do
            len = @raw.getbyte(@pos)
            @pos += 1
            break if len.nil? || len.zero?

            @pos += len
          end
        end

        def read_image_block
          _l, _t, _w, _h, flags = @raw.byteslice(@pos, 9).unpack('vvvvC')
          @pos += 9
          @active_ct = flags.anybits?(0x80) ? read_ct(2 << (flags & 7)) : @global_ct
          min_code = @raw.getbyte(@pos)
          @pos += 1
          lzw_decode(read_subblocks, min_code)
        end

        def read_subblocks
          out = +''.b
          loop do
            len = @raw.getbyte(@pos)
            @pos += 1
            break if len.nil? || len.zero?

            out << @raw.byteslice(@pos, len)
            @pos += len
          end
          out
        end

        def lzw_decode(data, min_code)
          GifLzwDecoder.new(data, min_code).decode(@width * @height)
        end

        def build_buffer(indices)
          rgba = unpack_rgba(indices, @active_ct || @global_ct)
          has_alpha = !@transparent.nil?
          meta = { format: 'gif', size: @raw.bytesize, has_alpha:, channels: has_alpha ? 4 : 3 }
          PixelBuffer.new(width: @width, height: @height, data: rgba, meta:)
        end

        def unpack_rgba(indices, color_table)
          rgba = +''.b
          (@width * @height).times do |idx|
            ci = indices[idx] || 0
            rgb = color_table[ci] || [0, 0, 0]
            rgba << [*rgb, @transparent && ci == @transparent ? 0 : 255].pack('C4')
          end
          rgba
        end
      end

      # Variable-width GIF LZW decompressor.
      class GifLzwDecoder
        def initialize(data, min_code)
          @data = data
          @min_code = min_code
          @clear = 1 << min_code
          @eoi = @clear + 1
          @bit_pos = 0
          reset_dict
        end

        def decode(limit)
          out = []
          prev = nil
          while out.length < limit
            code = read_code
            break if code.nil? || code == @eoi
            next reset_dict && (prev = nil) if code == @clear

            prev = emit_code(code, prev, out)
          end
          out
        end

        private

        def reset_dict
          @dict = Array.new(@clear + 2) { |idx| idx < @clear ? [idx] : [] }
          @code_size = @min_code + 1
        end

        def emit_code(code, prev, out)
          entry = @dict[code] || (prev ? prev + [prev.first] : nil)
          return nil unless entry

          out.concat(entry)
          append_entry(prev + [entry.first]) if prev
          entry
        end

        def append_entry(seq)
          return if @dict.length >= 4096

          @dict << seq
          @code_size += 1 if @dict.length == (1 << @code_size) && @code_size < 12
        end

        def read_code
          return nil if (@bit_pos + @code_size) > @data.bytesize * 8

          val = 0
          @code_size.times do |idx|
            bp = @bit_pos + idx
            val |= ((@data.getbyte(bp >> 3) >> (bp & 7)) & 1) << idx
          end
          @bit_pos += @code_size
          val
        end
      end
    end
  end
end
