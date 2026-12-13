# frozen_string_literal: true

require_relative 'jpeg_encoder'
require_relative 'jpeg_decoder'

module Molecule
  module Providers
    module Imaging
      # High-level facade for baseline JPEG encoding, decoding, and header inspection.
      module Jpeg
        module_function

        def encode_rgb(rgb, width, height, quality: 80, app1: nil)
          JpegEncoder.new(rgb, width, height, quality:, app1:).encode
        end

        def encode_rgba(rgba, width, height, quality: 80, app1: nil)
          rgb = +''.b
          (width * height).times { |i| rgb << rgba.byteslice(i * 4, 3) }
          encode_rgb(rgb, width, height, quality:, app1:)
        end

        def decode(bytes)
          dec = JpegDecoder.new(bytes)
          {
            width: dec.width, height: dec.height, format: 'jpeg',
            has_alpha: false, channels: dec.channels || 3,
            density: dec.density, orientation: dec.orientation,
            app1: dec.app1, data: dec.decode_rgba
          }
        end

        def read_header(bytes)
          dec = JpegDecoder.new(bytes)
          {
            width: dec.width, height: dec.height, format: 'jpeg',
            has_alpha: false, channels: dec.channels || 3,
            density: dec.density, orientation: dec.orientation
          }
        end
      end
    end
  end
end
