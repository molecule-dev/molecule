# frozen_string_literal: true

module Molecule
  module Utilities
    module ExportPptx
      # Image-format safety guard blocking ICNS, JXL, and HEIF inputs.
      module ImageSafety
        BLOCKED_LABELS = {
          'icns' => 'ICNS (macOS icon bundle)',
          'jxl' => 'JPEG XL',
          'heif' => 'HEIF/HEIC'
        }.freeze

        HEIF_BRANDS = %w[heic heix heim heis hevc hevx mif1 msf1].freeze

        ICNS_LABEL = %r{(?:\A|[./])icns\b}
        JXL_LABEL = %r{(?:\A|[./])jxl\b}
        HEIF_LABEL = %r{(?:\A|[./])(?:heic|heif)\b}

        LABEL_MATCHERS = [
          ['icns', ICNS_LABEL, ['image/x-icns'].freeze].freeze,
          ['jxl', JXL_LABEL, ['image/jxl'].freeze].freeze,
          ['heif', HEIF_LABEL, ['image/heic', 'image/heif'].freeze].freeze
        ].freeze

        BINARY_MIMES = [
          ['image/png', ->(raw) { raw.getbyte(0) == 0x89 && raw.byteslice(1, 3) == 'PNG' }].freeze,
          ['image/jpeg', ->(raw) { raw.getbyte(0) == 0xff && raw.getbyte(1) == 0xd8 && raw.getbyte(2) == 0xff }].freeze,
          ['image/gif', ->(raw) { %w[GIF87a GIF89a].include?(raw.byteslice(0, 6)) }].freeze,
          ['image/webp', ->(raw) { raw.byteslice(0, 4) == 'RIFF' && raw.byteslice(8, 4) == 'WEBP' }].freeze,
          ['image/bmp', ->(raw) { raw.byteslice(0, 2) == 'BM' }].freeze
        ].freeze

        module_function

        def sniff_blocked_format(bytes)
          raw = bytes.to_s.b
          return sniff_short_magic(raw) if sniff_short_magic(raw)

          sniff_isobmff_brand(raw)
        end

        def sniff_short_magic(raw)
          return nil if raw.bytesize < 4
          return 'icns' if raw.byteslice(0, 4) == 'icns'
          return 'jxl' if raw.getbyte(0) == 0xff && raw.getbyte(1) == 0x0a

          nil
        end

        def sniff_isobmff_brand(raw)
          return nil if raw.bytesize < 12
          return nil unless raw.byteslice(4, 4) == 'ftyp'

          brand = raw.byteslice(8, 4)
          return 'jxl' if brand == 'jxl '
          return 'heif' if HEIF_BRANDS.include?(brand)

          nil
        end

        def blocked_format_from_label(label)
          return nil unless label.is_a?(String) && !label.empty?

          lower = label.downcase
          entry = LABEL_MATCHERS.find { |_, rx, mimes| rx.match?(lower) || mimes.any? { |m| lower.include?(m) } }
          entry&.first
        end

        def assert_safe_image_format(input)
          found = detect_blocked(input)
          return unless found

          raise StandardError, refused_message(found)
        end

        def detect_blocked(input)
          bytes = input[:bytes] || input['bytes']
          (bytes ? sniff_blocked_format(bytes) : nil) ||
            blocked_format_from_label(input[:mimeType] || input['mimeType']) ||
            blocked_format_from_label(input[:src] || input['src'])
        end

        def refused_message(found)
          label = BLOCKED_LABELS.fetch(found, found)
          "Unsupported image format: #{label}. Deck export refuses it because the " \
            'image measurement library has an unpatched denial-of-service flaw in that parser ' \
            '(GHSA-w3rx-r6r6-pgpr, GHSA-5p2g-fcmc-qvqq). Convert the image to PNG or JPEG.'
        end

        def sniff_image_mime(bytes)
          raw = bytes.to_s.b
          return sniff_binary_mime(raw) if sniff_binary_mime(raw)

          head = raw.byteslice(0, 256).to_s.lstrip
          head.start_with?('<') && /<svg[\s>]/.match?(head) ? 'image/svg+xml' : nil
        end

        def sniff_binary_mime(raw)
          entry = BINARY_MIMES.find { |_, matcher| matcher.call(raw) }
          entry&.first
        end
      end
    end
  end
end
