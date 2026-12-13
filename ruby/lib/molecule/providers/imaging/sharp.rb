# frozen_string_literal: true

require_relative 'jpeg'
require_relative 'png_codec'
require_relative 'raster_codecs'
require_relative 'webp_avif'

module Molecule
  module Providers
    # Pure-Ruby image codecs, processing providers, compositor, and canvas renderer.
    module Imaging
      # Shared format dispatcher for decoding, encoding, and header inspection.
      module CodecRouter
        DECODERS = [
          [->(raw) { PngCodec.png?(raw) }, ->(raw) { PngCodec.decode(raw) }],
          [->(raw) { jpeg?(raw) }, ->(raw) { decode_jpeg(raw) }],
          [->(raw) { GifCodec.gif?(raw) }, ->(raw) { GifCodec.decode(raw) }],
          [->(raw) { TiffCodec.tiff?(raw) }, ->(raw) { TiffCodec.decode(raw) }],
          [->(raw) { BmpCodec.bmp?(raw) }, ->(raw) { BmpCodec.decode(raw) }],
          [->(raw) { WebpAvifCodec.webp?(raw) }, ->(raw) { WebpAvifCodec.decode_webp(raw) }],
          [->(raw) { WebpAvifCodec.avif?(raw) }, ->(raw) { WebpAvifCodec.decode_avif(raw) }]
        ].freeze

        HEADER_READERS = [
          [->(raw) { PngCodec.png?(raw) }, ->(raw) { PngCodec.read_header(raw) }],
          [->(raw) { jpeg?(raw) }, ->(raw) { Jpeg.read_header(raw).merge(size: raw.bytesize) }],
          [->(raw) { WebpAvifCodec.webp?(raw) }, ->(raw) { WebpAvifCodec.read_webp_header(raw) }],
          [->(raw) { WebpAvifCodec.avif?(raw) }, ->(raw) { WebpAvifCodec.read_avif_header(raw) }]
        ].freeze

        ENCODERS = {
          'jpeg' => ->(buf, opts) { encode_jpeg(buf, opts) },
          'jpg' => ->(buf, opts) { encode_jpeg(buf, opts) },
          'png' => ->(buf, opts) { encode_png(buf, opts) },
          'webp' => ->(buf, _opts) { WebpAvifCodec.encode_webp(buf) },
          'avif' => ->(buf, _opts) { WebpAvifCodec.encode_avif(buf) },
          'gif' => ->(buf, _opts) { GifCodec.encode(buf) },
          'tiff' => ->(buf, _opts) { TiffCodec.encode(buf) },
          'bmp' => ->(buf, _opts) { BmpCodec.encode(buf) }
        }.freeze

        module_function

        def jpeg?(raw)
          raw.bytesize >= 2 && raw.byteslice(0, 2) == "\xFF\xD8".b
        end

        def decode(bytes, limit_pixels: 268_402_689)
          buf = decode_by_magic(bytes.b)
          check_pixel_limit(buf.width, buf.height, limit_pixels)
          buf
        end

        def decode_by_magic(raw)
          pair = DECODERS.find { |pred, _| pred.call(raw) }
          raise ArgumentError, 'Unsupported or corrupt image input' unless pair

          pair.last.call(raw)
        end

        def decode_jpeg(raw)
          dec = Jpeg.decode(raw)
          meta = dec.slice(:format, :has_alpha, :channels, :density, :orientation, :app1).merge(size: raw.bytesize)
          PixelBuffer.new(width: dec[:width], height: dec[:height], data: dec[:data], meta:)
        end

        def read_metadata(bytes)
          raw = bytes.b
          pair = HEADER_READERS.find { |pred, _| pred.call(raw) }
          return pair.last.call(raw) if pair

          buf = decode_by_magic(raw)
          buf.meta.merge(width: buf.width, height: buf.height, size: raw.bytesize)
        end

        def encode(buf, format, opts = {})
          encoder = ENCODERS[format.to_s]
          raise ArgumentError, "Unsupported image format: #{format}" unless encoder

          encoder.call(buf, opts)
        end

        def encode_png(buf, opts)
          PngCodec.encode(buf, compression: opts.fetch(:png_compression, 6),
                               keep_metadata: opts[:keep_metadata] == true)
        end

        def encode_jpeg(buf, opts)
          app1 = opts[:keep_metadata] ? buf.meta[:app1] : nil
          Jpeg.encode_rgba(buf.data, buf.width, buf.height, quality: opts.fetch(:quality, 80), app1:)
        end

        def check_pixel_limit(width, height, limit)
          return unless limit && limit != false && (width * height) > limit

          raise ArgumentError, 'Input image exceeds pixel limit'
        end
      end

      # Pure-Ruby Sharp-compatible ImageProvider for @molecule/api-image-sharp.
      class SharpProvider
        def initialize(config = {})
          cfg = (config || {}).transform_keys(&:to_sym)
          @jpeg_quality = cfg.fetch(:defaultJpegQuality, 80)
          @png_compression = cfg.fetch(:defaultPngCompression, 6)
          @webp_quality = cfg.fetch(:defaultWebpQuality, 80)
          @avif_quality = cfg.fetch(:defaultAvifQuality, 50)
          @strip_metadata = cfg.fetch(:stripMetadata, true)
          @limit_pixels = cfg.key?(:limitInputPixels) ? cfg[:limitInputPixels] : 268_402_689
        end

        def resize(input, options)
          buf = CodecRouter.decode(input, limit_pixels: @limit_pixels).auto_orient
          out = FitResize.apply(buf, options)
          encode_with_defaults(out, buf.meta[:format] || 'png', nil, !@strip_metadata)
        end

        def crop(input, options)
          opts = options.transform_keys(&:to_sym)
          buf = CodecRouter.decode(input, limit_pixels: @limit_pixels)
          out = PixelOps.crop(buf, left: opts[:left].to_i, top: opts[:top].to_i,
                                   width: opts[:width].to_i, height: opts[:height].to_i)
          encode_with_defaults(out, buf.meta[:format] || 'png', nil, false)
        end

        def convert(input, format, quality = nil)
          buf = CodecRouter.decode(input, limit_pixels: @limit_pixels)
          encode_with_defaults(buf, format.to_s, quality, false)
        end

        def thumbnail(input, size)
          resize(input, width: size, height: size, fit: 'cover')
        end

        def optimize(input, options = nil)
          opts = (options || {}).transform_keys(&:to_sym)
          buf = CodecRouter.decode(input, limit_pixels: @limit_pixels).auto_orient
          fmt = (opts[:format] || buf.meta[:format] || 'jpeg').to_s
          strip = opts.key?(:stripMetadata) && !opts[:stripMetadata].nil? ? opts[:stripMetadata] : @strip_metadata
          encode_with_defaults(buf, fmt, opts[:quality], !strip)
        end

        def get_metadata(input)
          raw = CodecRouter.read_metadata(input)
          {
            width: raw[:width] || 0, height: raw[:height] || 0, format: raw[:format] || 'unknown',
            size: input.b.bytesize, hasAlpha: raw[:has_alpha] == true,
            channels: raw[:channels], density: raw[:density], orientation: raw[:orientation]
          }.compact
        end

        def rotate(input, options)
          opts = options.transform_keys(&:to_sym)
          buf = CodecRouter.decode(input, limit_pixels: @limit_pixels)
          out = buf.rotate(opts[:angle].to_f, background: opts[:background])
          encode_with_defaults(out, buf.meta[:format] || 'png', nil, false)
        end

        def flip(input)
          buf = CodecRouter.decode(input, limit_pixels: @limit_pixels)
          encode_with_defaults(PixelOps.flip_vertical(buf), buf.meta[:format] || 'png', nil, false)
        end

        def flop(input)
          buf = CodecRouter.decode(input, limit_pixels: @limit_pixels)
          encode_with_defaults(PixelOps.flip_horizontal(buf), buf.meta[:format] || 'png', nil, false)
        end

        def decode(buffer)
          buf = CodecRouter.decode(buffer, limit_pixels: @limit_pixels)
          { data: buf.data, width: buf.width, height: buf.height }
        end

        def encode(raw, format, quality = nil)
          buf = PixelBuffer.new(width: raw[:width], height: raw[:height], data: raw[:data])
          encode_with_defaults(buf, format.to_s, quality, false)
        end

        def resize_raw(raw, width, height)
          buf = PixelBuffer.new(width: raw[:width], height: raw[:height], data: raw[:data])
          out = PixelOps.resize_bilinear(buf, width, height)
          { data: out.data, width: out.width, height: out.height }
        end

        private

        def encode_with_defaults(buf, fmt, quality, keep_metadata)
          q = quality || default_quality_for(fmt)
          CodecRouter.encode(buf, fmt, quality: q, png_compression: @png_compression, keep_metadata:)
        end

        def default_quality_for(fmt)
          case fmt
          when 'webp' then @webp_quality
          when 'avif' then @avif_quality
          else @jpeg_quality
          end
        end
      end

      module_function

      def create_sharp_provider(config = {})
        SharpProvider.new(config)
      end
    end
  end
end
