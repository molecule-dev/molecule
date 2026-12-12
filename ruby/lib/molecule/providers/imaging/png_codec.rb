# frozen_string_literal: true

require 'chunky_png'
require 'zlib'
require_relative 'jpeg_decoder'
require_relative 'pixel_buffer'

module Molecule
  module Providers
    module Imaging
      # PNG codec built on ChunkyPNG with chunk-level metadata inspection and preservation.
      module PngCodec
        PNG_SIG = "\x89PNG\r\n\x1A\n".b.freeze
        META_CHUNKS = %w[tEXt iTXt zTXt eXIf].freeze

        module_function

        def png?(bytes) = bytes.b.start_with?(PNG_SIG)

        def decode(bytes)
          raw = bytes.b
          info = inspect_chunks(raw)
          img = ChunkyPNG::Image.from_blob(raw)
          rgba = img.to_rgba_stream
          meta = build_meta(info, raw.bytesize)
          PixelBuffer.new(width: img.width, height: img.height, data: rgba, meta:)
        end

        def read_header(bytes)
          raw = bytes.b
          info = inspect_chunks(raw)
          build_meta(info, raw.bytesize).merge(width: info[:width], height: info[:height])
        end

        def encode(buf, compression: 6, keep_metadata: false)
          img = ChunkyPNG::Image.from_rgba_stream(buf.width, buf.height, buf.data)
          blob = img.to_blob(compression: compression.to_i.clamp(0, 9), color_mode: ChunkyPNG::COLOR_TRUECOLOR_ALPHA)
          return blob unless keep_metadata && buf.meta[:png_chunks]&.any?

          inject_chunks(blob, buf.meta[:png_chunks])
        end

        def inspect_chunks(raw)
          info = { width: 0, height: 0, color_type: 6, density: 72, orientation: nil, chunks: [] }
          pos = 8
          while pos + 12 <= raw.bytesize
            len = raw.byteslice(pos, 4).unpack1('N')
            type = raw.byteslice(pos + 4, 4)
            data = raw.byteslice(pos + 8, len)
            record_chunk(info, type, data)
            pos += 12 + len
          end
          info
        end

        def record_chunk(info, type, data)
          case type
          when 'IHDR' then parse_ihdr(info, data)
          when 'pHYs' then parse_phys(info, data)
          when 'eXIf' then record_exif(info, data)
          else info[:chunks] << [type, data] if META_CHUNKS.include?(type)
          end
        end

        def parse_ihdr(info, data)
          info[:width], info[:height] = data.byteslice(0, 8).unpack('N2')
          info[:color_type] = data.getbyte(9)
        end

        def parse_phys(info, data)
          return unless data.bytesize >= 9 && data.getbyte(8) == 1

          ppm = data.byteslice(0, 4).unpack1('N')
          info[:density] = (ppm / 39.3701).round if ppm.positive?
        end

        def record_exif(info, data)
          info[:orientation] = ExifReader.orientation_from_tiff(data)
          info[:chunks] << ['eXIf', data]
        end

        def build_meta(info, size)
          has_alpha, channels = color_type_channels(info[:color_type])
          {
            format: 'png', size:, has_alpha:, channels:,
            density: info[:density], orientation: info[:orientation],
            png_chunks: info[:chunks]
          }
        end

        def color_type_channels(color_type)
          case color_type
          when 0 then [false, 1]
          when 2 then [false, 3]
          when 4 then [true, 2]
          else [true, 4]
          end
        end

        def inject_chunks(blob, chunks)
          iend_pos = blob.rindex('IEND'.b) - 4
          extra = chunks.map { |type, data| build_chunk(type, data) }.join
          blob.byteslice(0, iend_pos) + extra + blob.byteslice(iend_pos..)
        end

        def build_chunk(type, data)
          body = type.b + data.b
          [data.bytesize].pack('N') + body + [Zlib.crc32(body)].pack('N')
        end
      end
    end
  end
end
