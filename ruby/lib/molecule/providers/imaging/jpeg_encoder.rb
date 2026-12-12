# frozen_string_literal: true

require_relative 'jpeg_tables'

module Molecule
  module Providers
    module Imaging
      # Writes entropy-coded JPEG bitstreams with 0xFF00 byte stuffing.
      class JpegBitWriter
        def initialize(out)
          @out = out
          @buf = 0
          @bits = 0
        end

        def write(value, length)
          return if length <= 0

          @buf = (@buf << length) | (value & ((1 << length) - 1))
          @bits += length
          flush_bytes
        end

        def flush_pad
          return if @bits.zero?

          pad = 8 - @bits
          write((1 << pad) - 1, pad)
        end

        private

        def flush_bytes
          while @bits >= 8
            @bits -= 8
            byte = (@buf >> @bits) & 0xff
            @out << byte.chr
            @out << "\x00" if byte == 0xff
          end
        end
      end

      # Forward 8x8 separable DCT and zigzag quantization for JPEG encoding.
      module JpegFdct
        module_function

        def transform_block(block, quant)
          tmp = Array.new(64, 0.0)
          8.times { |row| row_dct(block, tmp, row * 8) }
          out = Array.new(64, 0)
          8.times { |col_u| col_dct_quant(tmp, out, col_u, quant) }
          out
        end

        def row_dct(block, tmp, row_off)
          8.times do |col_u|
            sum = 0.0
            8.times { |col| sum += block[row_off + col] * JpegTables::COS[col_u][col] }
            tmp[row_off + col_u] = sum * JpegTables::ALPHA[col_u] * 0.5
          end
        end

        def col_dct_quant(tmp, out, col_u, quant)
          8.times do |row_v|
            idx = (row_v * 8) + col_u
            out[JpegTables::ZIGZAG[idx]] = (col_coeff(tmp, col_u, row_v) / quant[idx]).round
          end
        end

        def col_coeff(tmp, col_u, row_v)
          sum = 0.0
          8.times { |row| sum += tmp[(row * 8) + col_u] * JpegTables::COS[row_v][row] }
          sum * JpegTables::ALPHA[row_v] * 0.5
        end
      end

      # Emits JFIF JPEG marker segments (SOI, APP0, APP1, DQT, SOF0, DHT, SOS).
      module JpegHeaderWriter
        module_function

        def write_all(out, spec)
          out << "\xFF\xD8\xFF\xE0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00".b
          write_segment(out, "\xFF\xE1".b, spec[:app1].b) if spec[:app1]
          write_frame_tables(out, spec)
          write_segment(out, "\xFF\xDA".b, [3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0].pack('C*'))
        end

        def write_frame_tables(out, spec)
          write_dqt(out, 0, spec[:q_lum])
          write_dqt(out, 1, spec[:q_chr])
          write_sof0(out, spec[:width], spec[:height])
          write_all_dht(out)
        end

        def write_segment(out, marker, body)
          out << marker << [body.bytesize + 2].pack('n') << body
        end

        def write_dqt(out, tbl_id, table)
          zz = JpegTables::UNZIGZAG.map { |idx| table[idx] }
          out << "\xFF\xDB".b << [67, tbl_id].pack('nC') << zz.pack('C*')
        end

        def write_sof0(out, width, height)
          body = [8, height, width, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1].pack('CnnC*')
          write_segment(out, "\xFF\xC0".b, body)
        end

        def write_all_dht(out)
          write_dht(out, 0x00, JpegTables::STD_DC_LUM_NRCODES, JpegTables::STD_DC_LUM_VALUES)
          write_dht(out, 0x10, JpegTables::STD_AC_LUM_NRCODES, JpegTables::STD_AC_LUM_VALUES)
          write_dht(out, 0x01, JpegTables::STD_DC_CHR_NRCODES, JpegTables::STD_DC_CHR_VALUES)
          write_dht(out, 0x11, JpegTables::STD_AC_CHR_NRCODES, JpegTables::STD_AC_CHR_VALUES)
        end

        def write_dht(out, info, nrcodes, values)
          write_segment(out, "\xFF\xC4".b, [info, *nrcodes, *values].pack('C*'))
        end
      end

      # Pure-Ruby baseline DCT JFIF JPEG encoder (4:4:4 YCbCr).
      class JpegEncoder
        DC_LUM = JpegTables.build_huffman_encode_table(JpegTables::STD_DC_LUM_NRCODES, JpegTables::STD_DC_LUM_VALUES)
        DC_CHR = JpegTables.build_huffman_encode_table(JpegTables::STD_DC_CHR_NRCODES, JpegTables::STD_DC_CHR_VALUES)
        AC_LUM = JpegTables.build_huffman_encode_table(JpegTables::STD_AC_LUM_NRCODES, JpegTables::STD_AC_LUM_VALUES)
        AC_CHR = JpegTables.build_huffman_encode_table(JpegTables::STD_AC_CHR_NRCODES, JpegTables::STD_AC_CHR_VALUES)
        LUM_TABLES = [DC_LUM, AC_LUM].freeze
        CHR_TABLES = [DC_CHR, AC_CHR].freeze

        def initialize(rgb, width, height, quality: 80, app1: nil)
          @rgb = rgb.b
          @width = width
          @height = height
          @q_lum = JpegTables.scale_quant(JpegTables::LUM_QUANT, quality)
          @q_chr = JpegTables.scale_quant(JpegTables::CHR_QUANT, quality)
          @app1 = app1
          @out = +''.b
        end

        def encode
          JpegHeaderWriter.write_all(@out, width: @width, height: @height, q_lum: @q_lum, q_chr: @q_chr, app1: @app1)
          encode_scan
          @out << "\xFF\xD9".b
        end

        private

        def encode_scan
          writer = JpegBitWriter.new(@out)
          prev = [0, 0, 0]
          (0...@height).step(8) do |blk_y|
            (0...@width).step(8) { |blk_x| encode_mcu(writer, blk_x, blk_y, prev) }
          end
          writer.flush_pad
        end

        def encode_mcu(writer, blk_x, blk_y, prev)
          blocks = extract_ycbcr_blocks(blk_x, blk_y)
          prev[0] = encode_du(writer, blocks[0], @q_lum, prev[0], LUM_TABLES)
          prev[1] = encode_du(writer, blocks[1], @q_chr, prev[1], CHR_TABLES)
          prev[2] = encode_du(writer, blocks[2], @q_chr, prev[2], CHR_TABLES)
        end

        def extract_ycbcr_blocks(blk_x, blk_y)
          blocks = Array.new(3) { Array.new(64) }
          8.times { |row_off| fill_row(blk_x, blk_y, row_off, blocks) }
          blocks
        end

        def fill_row(blk_x, blk_y, row_off, blocks)
          pos_y = [blk_y + row_off, @height - 1].min
          8.times do |col_off|
            pos_x = [blk_x + col_off, @width - 1].min
            write_ycbcr_pixel(blocks, (row_off * 8) + col_off, ((pos_y * @width) + pos_x) * 3)
          end
        end

        def write_ycbcr_pixel(blocks, idx, off)
          ycbcr = rgb_to_ycbcr(*@rgb.byteslice(off, 3).unpack('C3'))
          3.times { |chan| blocks[chan][idx] = ycbcr[chan] }
        end

        def rgb_to_ycbcr(red, green, blue)
          [(0.299 * red) + (0.587 * green) + (0.114 * blue) - 128.0,
           (-0.168736 * red) - (0.331264 * green) + (0.5 * blue),
           (0.5 * red) - (0.418688 * green) - (0.081312 * blue)]
        end

        def encode_du(writer, block, quant, prev_dc, tables)
          zigzag = JpegFdct.transform_block(block, quant)
          encode_dc(writer, zigzag[0] - prev_dc, tables[0])
          encode_ac(writer, zigzag, tables[1])
          zigzag[0]
        end

        def encode_dc(writer, diff, dc_tbl)
          cat, bits = vli(diff)
          writer.write(*dc_tbl.fetch(cat))
          writer.write(bits, cat) if cat.positive?
        end

        def encode_ac(writer, zigzag, ac_tbl)
          last = 63
          last -= 1 while last.positive? && zigzag[last].zero?
          return writer.write(*ac_tbl.fetch(0x00)) if last.zero?

          write_ac_runs(writer, zigzag, last, ac_tbl)
          writer.write(*ac_tbl.fetch(0x00)) if last < 63
        end

        def write_ac_runs(writer, zigzag, last, ac_tbl)
          zeros = 0
          (1..last).each do |idx|
            next zeros += 1 if zigzag[idx].zero?

            emit_ac_nonzero(writer, ac_tbl, zeros, zigzag[idx])
            zeros = 0
          end
        end

        def emit_ac_nonzero(writer, ac_tbl, zeros, coeff)
          while zeros >= 16
            writer.write(*ac_tbl.fetch(0xf0))
            zeros -= 16
          end
          cat, bits = vli(coeff)
          writer.write(*ac_tbl.fetch((zeros << 4) | cat))
          writer.write(bits, cat)
        end

        def vli(val)
          return [0, 0] if val.zero?

          cat = val.abs.bit_length
          [cat, val.positive? ? val : ((1 << cat) - 1 + val)]
        end
      end
    end
  end
end
