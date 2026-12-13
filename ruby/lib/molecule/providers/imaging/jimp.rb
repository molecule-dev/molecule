# frozen_string_literal: true

require_relative 'sharp'

module Molecule
  module Providers
    # Pure-Ruby Jimp-compatible ImageProvider for @molecule/api-image-jimp.
    module Imaging
      JIMP_SUPPORTED_FORMATS = %w[jpeg png gif tiff].freeze

      # Pure-Ruby Jimp-compatible ImageProvider rejecting WebP/AVIF early.
      class JimpProvider
        def self.supported_formats = JIMP_SUPPORTED_FORMATS

        def self.unsupported_format_error(format, direction)
          ArgumentError.new(
            "jimp does not support the \"#{format}\" #{direction} format — " \
            'use @molecule/api-image-sharp for WebP/AVIF. ' \
            "jimp supports: #{JIMP_SUPPORTED_FORMATS.join(', ')}."
          )
        end

        def initialize(config = {})
          cfg = (config || {}).transform_keys(&:to_sym)
          @jpeg_quality = cfg.fetch(:defaultJpegQuality, 80)
          @png_compression = cfg.fetch(:defaultPngDeflateLevel, 6)
        end

        def resize(input, options)
          opts = options.transform_keys(&:to_sym)
          buf = load_image(input)
          out = apply_jimp_resize(buf, opts[:width], opts[:height])
          save_image(out, buf.meta[:format] || 'png')
        end

        def crop(input, options)
          opts = options.transform_keys(&:to_sym)
          buf = load_image(input)
          out = PixelOps.crop(buf, left: opts[:left].to_i, top: opts[:top].to_i,
                                   width: opts[:width].to_i, height: opts[:height].to_i)
          save_image(out, buf.meta[:format] || 'png')
        end

        def convert(input, format, quality = nil)
          validate_output_format(format)
          buf = load_image(input)
          save_image(buf, format.to_s, quality: quality || @jpeg_quality)
        end

        def thumbnail(input, size)
          buf = load_image(input)
          scaled = scale_to_cover(buf, size)
          save_image(center_crop(scaled, size), buf.meta[:format] || 'png')
        end

        def scale_to_cover(buf, size)
          ratio = [size.fdiv(buf.width), size.fdiv(buf.height)].max
          PixelOps.resize_bilinear(buf, (buf.width * ratio).round, (buf.height * ratio).round)
        end

        def center_crop(scaled, size)
          left = ((scaled.width - size) / 2.0).round
          top = ((scaled.height - size) / 2.0).round
          PixelOps.crop(scaled, left:, top:, width: size, height: size)
        end

        def optimize(input, options = nil)
          opts = (options || {}).transform_keys(&:to_sym)
          validate_output_format(opts[:format]) if opts[:format]
          buf = load_image(input)
          fmt = (opts[:format] || buf.meta[:format] || 'png').to_s
          save_image(buf, fmt, quality: opts[:quality] || @jpeg_quality)
        end

        def get_metadata(input)
          buf = load_image(input)
          {
            width: buf.width, height: buf.height, format: buf.meta[:format] || 'unknown',
            size: input.b.bytesize, hasAlpha: buf.any_transparent?
          }
        end

        def rotate(input, options)
          opts = options.transform_keys(&:to_sym)
          buf = load_image(input)
          save_image(buf.rotate(opts[:angle].to_f), buf.meta[:format] || 'png')
        end

        def flip(input)
          buf = load_image(input)
          save_image(PixelOps.flip_vertical(buf), buf.meta[:format] || 'png')
        end

        def flop(input)
          buf = load_image(input)
          save_image(PixelOps.flip_horizontal(buf), buf.meta[:format] || 'png')
        end

        private

        def validate_output_format(format)
          return if JIMP_SUPPORTED_FORMATS.include?(format.to_s)

          raise self.class.unsupported_format_error(format.to_s, 'output')
        end

        def load_image(input)
          raw = input.b
          bad = detect_unsupported_input(raw)
          raise self.class.unsupported_format_error(bad, 'input') if bad

          CodecRouter.decode(raw, limit_pixels: false)
        end

        def detect_unsupported_input(raw)
          return nil if raw.bytesize < 12
          return 'webp' if WebpAvifCodec.webp?(raw)
          return 'avif' if WebpAvifCodec.avif?(raw)

          nil
        end

        def apply_jimp_resize(buf, width, height)
          return buf unless width || height

          target_w, target_h = FitResize.resolve_targets(buf, width:, height:)
          PixelOps.resize_bilinear(buf, target_w, target_h)
        end

        def save_image(buf, fmt, quality: @jpeg_quality)
          CodecRouter.encode(buf, fmt, quality:, png_compression: @png_compression)
        end
      end

      module_function

      def create_jimp_provider(config = {})
        JimpProvider.new(config)
      end

      def jimp_supported_formats = JIMP_SUPPORTED_FORMATS
    end
  end
end
