# frozen_string_literal: true

require_relative 'jpeg_tables'

module Molecule
  module Providers
    module Imaging
      # Reads entropy-coded JPEG bitstreams, unstuffing 0xFF00 sequences.
      class JpegBitReader
        def initialize(bytes, pos)
          @bytes = bytes
          @pos = pos
          @buf = 0
          @bits = 0
        end

        def align_byte
          @buf = 0
          @bits = 0
        end

        def read_bit
          fill_byte if @bits.zero?
          @bits -= 1
          (@buf >> @bits) & 1
        end

        def read_bits(count)
          val = 0
          count.times { val = (val << 1) | read_bit }
          val
        end

        def read_signed(count)
          return 0 if count.zero?

          val = read_bits(count)
          val < (1 << (count - 1)) ? val - ((1 << count) - 1) : val
        end

        def decode_huffman(table)
          code = 0
          (1..16).each do |len|
            code = (code << 1) | read_bit
            sym = table[len]&.[](code)
            return sym unless sym.nil?
          end
          raise ArgumentError, 'Invalid JPEG Huffman code'
        end

        def skip_restart_marker
          align_byte
          @pos += 1 while @pos < @bytes.bytesize && @bytes.getbyte(@pos) != 0xff
          @pos += 2 if @pos + 1 < @bytes.bytesize
        end

        private

        def fill_byte
          return (@buf = 0) && (@bits = 8) if @pos >= @bytes.bytesize

          byte = @bytes.getbyte(@pos)
          @pos += 1
          @pos += 1 if byte == 0xff && @pos < @bytes.bytesize && @bytes.getbyte(@pos).zero?
          @buf = byte
          @bits = 8
        end
      end

      # Inverse 8x8 separable DCT for JPEG decoding.
      module JpegIdct
        module_function

        def transform_block(zigzag, quant)
          deq = Array.new(64, 0.0)
          64.times { |idx| deq[JpegTables::UNZIGZAG[idx]] = zigzag[idx] * quant[idx] }
          tmp = Array.new(64, 0.0)
          8.times { |row| row_idct(deq, tmp, row * 8) }
          out = Array.new(64, 0.0)
          8.times { |col| col_idct(tmp, out, col) }
          out
        end

        def row_idct(deq, tmp, row_off)
          8.times do |col|
            sum = 0.0
            8.times { |idx| sum += JpegTables::ALPHA[idx] * deq[row_off + idx] * JpegTables::COS[idx][col] }
            tmp[row_off + col] = sum * 0.5
          end
        end

        def col_idct(tmp, out, col)
          8.times do |row|
            sum = 0.0
            8.times { |idx| sum += JpegTables::ALPHA[idx] * tmp[(idx * 8) + col] * JpegTables::COS[idx][row] }
            out[(row * 8) + col] = (sum * 0.5) + 128.0
          end
        end
      end

      # Parses EXIF APP1 orientation tag from JPEG or PNG eXIf bytes.
      module ExifReader
        module_function

        def orientation_from_app1(data)
          raw = data.b
          return nil unless raw.start_with?("Exif\x00\x00".b)

          orientation_from_tiff(raw.byteslice(6..))
        end

        def orientation_from_tiff(tiff)
          return nil if tiff.nil? || tiff.bytesize < 14

          little = tiff.byteslice(0, 2) == 'II'
          return nil unless little || tiff.byteslice(0, 2) == 'MM'

          read_ifd_orientation(tiff, unpack_u32(tiff, 4, little), little)
        end

        def read_ifd_orientation(tiff, ifd_off, little)
          return nil if ifd_off + 2 > tiff.bytesize

          unpack_u16(tiff, ifd_off, little).times do |idx|
            off = ifd_off + 2 + (idx * 12)
            break if off + 12 > tiff.bytesize
            return unpack_u16(tiff, off + 8, little) if unpack_u16(tiff, off, little) == 0x0112
          end
          nil
        end

        def unpack_u16(buf, off, little) = buf.byteslice(off, 2).unpack1(little ? 'v' : 'n')
        def unpack_u32(buf, off, little) = buf.byteslice(off, 4).unpack1(little ? 'V' : 'N')
      end

      # Parses DQT and DHT marker payloads into quantization and Huffman tables.
      module JpegTableParser
        module_function

        def parse_dqt(seg, quant)
          off = 0
          off = read_dqt_entry(seg, off, quant) while off < seg.bytesize
        end

        def read_dqt_entry(seg, off, quant)
          info = seg.getbyte(off)
          prec = (info >> 4) & 0x0f
          size = prec.zero? ? 64 : 128
          quant[info & 0x0f] = seg.byteslice(off + 1, size).unpack(prec.zero? ? 'C64' : 'n64')
          off + 1 + size
        end

        def parse_dht(seg, huff)
          off = 0
          off = read_dht_entry(seg, off, huff) while off < seg.bytesize
        end

        def read_dht_entry(seg, off, huff)
          info = seg.getbyte(off)
          counts = seg.byteslice(off + 1, 16).unpack('C16')
          total = counts.sum
          vals = seg.byteslice(off + 17, total).unpack('C*')
          huff[(info >> 4).zero? ? :dc : :ac][info & 0x0f] = JpegTables.build_huffman_decode_table(counts, vals)
          off + 17 + total
        end
      end

      # Parses JPEG marker segments (APP0, APP1, DQT, SOF, DHT, DRI, SOS).
      class JpegHeaderParser
        attr_reader :width, :height, :channels, :density, :orientation, :app1,
                    :quant, :huff, :comps, :max_h, :max_v, :restart_interval, :scan_start

        def initialize(bytes)
          @bytes = bytes.b
          @quant = {}
          @huff = { dc: {}, ac: {} }
          @comps = []
          @restart_interval = 0
          parse_markers
        end

        private

        def parse_markers
          pos = 2
          while (marker, next_pos = next_marker(pos))
            break if marker == 0xd9

            pos = handle_segment(marker, next_pos)
            break if marker == 0xda
          end
        end

        def next_marker(pos)
          while pos + 1 < @bytes.bytesize
            pos += 1 while pos < @bytes.bytesize && @bytes.getbyte(pos) != 0xff
            return nil if pos + 1 >= @bytes.bytesize

            marker = @bytes.getbyte(pos + 1)
            pos += 2
            return [marker, pos] unless skip_marker?(marker)
          end
          nil
        end

        def skip_marker?(marker) = marker.zero? || marker == 0xff || marker.between?(0xd0, 0xd8)

        def handle_segment(marker, pos)
          len = @bytes.byteslice(pos, 2).unpack1('n')
          seg = @bytes.byteslice(pos + 2, len - 2)
          dispatch_marker(marker, seg, pos + len)
          pos + len
        end

        def dispatch_marker(marker, seg, scan_start)
          case marker
          when 0xe0 then parse_app0(seg)
          when 0xe1 then parse_app1(seg)
          when 0xdb then JpegTableParser.parse_dqt(seg, @quant)
          when 0xc0, 0xc1 then parse_sof(seg)
          else dispatch_scan_marker(marker, seg, scan_start)
          end
        end

        def dispatch_scan_marker(marker, seg, scan_start)
          case marker
          when 0xc4 then JpegTableParser.parse_dht(seg, @huff)
          when 0xdd then @restart_interval = seg.unpack1('n')
          when 0xda then parse_sos(seg, scan_start)
          end
        end

        def parse_app0(seg)
          return unless seg.bytesize >= 12 && seg.start_with?("JFIF\x00".b)

          xd = seg.byteslice(8, 2).unpack1('n')
          @density = case seg.getbyte(7)
                     when 1 then xd
                     when 2 then (xd * 2.54).round
                     end
        end

        def parse_app1(seg)
          return unless seg.start_with?("Exif\x00\x00".b)

          @app1 = seg
          @orientation = ExifReader.orientation_from_app1(seg)
        end

        def parse_sof(seg)
          @height, @width, @channels = seg.byteslice(1, 5).unpack('nnC')
          @comps = (0...@channels).map { |idx| parse_comp(seg, 6 + (idx * 3)) }
          @max_h = @comps.map { |comp| comp[:h] }.max
          @max_v = @comps.map { |comp| comp[:v] }.max
        end

        def parse_comp(seg, off)
          cid, samp, qid = seg.byteslice(off, 3).unpack('CCC')
          { id: cid, h: samp >> 4, v: samp & 0x0f, qid:, dc: 0, ac: 0 }
        end

        def parse_sos(seg, scan_start)
          seg.getbyte(0).times do |idx|
            cid, tbl = seg.byteslice(1 + (idx * 2), 2).unpack('CC')
            comp = @comps.find { |item| item[:id] == cid }
            comp[:dc] = tbl >> 4
            comp[:ac] = tbl & 0x0f
          end
          @scan_start = scan_start
        end
      end

      # Converts decoded JPEG YCbCr/grayscale component planes to packed RGBA bytes.
      module JpegRgbaComposer
        module_function

        def compose(hdr, cols, planes)
          strides = hdr.comps.map { |comp| cols * comp[:h] * 8 }
          out = +''.b
          hdr.height.times { |row| compose_row(out, hdr, row, planes, strides) }
          out
        end

        def compose_row(out, hdr, row, planes, strides)
          hdr.width.times do |col|
            out << [*sample_rgb(hdr, [col, row], planes, strides), 255].pack('C4')
          end
        end

        def sample_rgb(hdr, coord, planes, strides)
          vals = hdr.comps.each_with_index.map { |comp, idx| sample_comp(hdr, planes[idx], strides[idx], comp, coord) }
          return [JpegTables.clamp_byte(vals[0])] * 3 if vals.length == 1

          ycbcr_to_rgb(vals[0], vals[1] - 128.0, vals[2] - 128.0)
        end

        def ycbcr_to_rgb(lum, chroma_b, chroma_r)
          [JpegTables.clamp_byte(lum + (1.402 * chroma_r)),
           JpegTables.clamp_byte(lum - (0.344136 * chroma_b) - (0.714136 * chroma_r)),
           JpegTables.clamp_byte(lum + (1.772 * chroma_b))]
        end

        def sample_comp(hdr, plane, stride, comp, coord)
          sx = (coord[0] * comp[:h]) / hdr.max_h
          sy = (coord[1] * comp[:v]) / hdr.max_v
          plane[(sy * stride) + sx]
        end
      end

      # Pure-Ruby baseline DCT JPEG decoder (supports grayscale, 4:4:4, 4:2:2, 4:2:0).
      class JpegDecoder
        def initialize(bytes)
          @bytes = bytes.b
          raise ArgumentError, 'Invalid JPEG: missing SOI' unless @bytes.byteslice(0, 2) == "\xFF\xD8".b

          @hdr = JpegHeaderParser.new(@bytes)
        end

        def width = @hdr.width
        def height = @hdr.height
        def channels = @hdr.channels
        def density = @hdr.density
        def orientation = @hdr.orientation
        def app1 = @hdr.app1

        def decode_rgba
          cols, rows = mcu_grid
          planes = decode_planes(cols, rows)
          JpegRgbaComposer.compose(@hdr, cols, planes)
        end

        private

        def mcu_grid
          [(width + (@hdr.max_h * 8) - 1) / (@hdr.max_h * 8),
           (height + (@hdr.max_v * 8) - 1) / (@hdr.max_v * 8)]
        end

        def decode_planes(cols, rows)
          planes = @hdr.comps.map { |comp| Array.new(rows * comp[:v] * 8 * cols * comp[:h] * 8, 128.0) }
          run_mcu_loop(cols, rows, planes)
          planes
        end

        def run_mcu_loop(cols, rows, planes)
          reader = JpegBitReader.new(@bytes, @hdr.scan_start)
          preds = Array.new(@hdr.comps.length, 0)
          mcu_idx = 0
          rows.times do |mcu_y|
            cols.times do |mcu_x|
              decode_one_mcu(reader, [mcu_x, mcu_y, cols], planes, preds)
              mcu_idx += 1
              maybe_restart(reader, preds, mcu_idx)
            end
          end
        end

        def maybe_restart(reader, preds, mcu_idx)
          interval = @hdr.restart_interval
          return unless interval.positive? && (mcu_idx % interval).zero?

          preds.fill(0)
          reader.skip_restart_marker
        end

        def decode_one_mcu(reader, grid, planes, preds)
          mcu_x, mcu_y, cols = grid
          @hdr.comps.each_with_index do |comp, comp_idx|
            stride = cols * comp[:h] * 8
            decode_comp_blocks(reader, comp, [mcu_x, mcu_y, stride], [planes[comp_idx], preds, comp_idx])
          end
        end

        def decode_comp_blocks(reader, comp, geom, state)
          mcu_x, mcu_y, stride = geom
          plane, preds, comp_idx = state
          comp[:v].times do |blk_v|
            comp[:h].times do |blk_h|
              block = decode_block(reader, comp, preds, comp_idx)
              write_block(plane, stride, ((mcu_x * comp[:h]) + blk_h) * 8, ((mcu_y * comp[:v]) + blk_v) * 8, block)
            end
          end
        end

        def decode_block(reader, comp, preds, comp_idx)
          zigzag = Array.new(64, 0)
          zigzag[0] = decode_dc_coeff(reader, comp, preds, comp_idx)
          decode_ac_coeffs(reader, @hdr.huff[:ac].fetch(comp[:ac]), zigzag)
          JpegIdct.transform_block(zigzag, @hdr.quant.fetch(comp[:qid]))
        end

        def decode_dc_coeff(reader, comp, preds, comp_idx)
          cat = reader.decode_huffman(@hdr.huff[:dc].fetch(comp[:dc]))
          preds[comp_idx] += reader.read_signed(cat)
        end

        def decode_ac_coeffs(reader, ac_tbl, zigzag)
          idx = 1
          while idx < 64
            sym = reader.decode_huffman(ac_tbl)
            break if sym.zero?

            idx += sym >> 4
            break if idx >= 64

            size = sym & 0x0f
            zigzag[idx] = reader.read_signed(size) if size.positive?
            idx += 1
          end
        end

        def write_block(plane, stride, org_x, org_y, block)
          8.times do |row|
            base = ((org_y + row) * stride) + org_x
            8.times { |col| plane[base + col] = block[(row * 8) + col] }
          end
        end
      end
    end
  end
end
