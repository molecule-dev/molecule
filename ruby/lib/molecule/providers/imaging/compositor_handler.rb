# frozen_string_literal: true

require_relative 'compositor'

module Molecule
  module Providers
    module Imaging
      # Layer, mask, buffer, and gradient validators for @molecule/api-image-compositor.
      module CompositorLayerValidator
        BLEND_MODES = %w[normal multiply screen overlay].freeze

        module_function

        def parse_layers(raw_layers)
          raw_layers.each_with_object([]) do |item, acc|
            layer = read_layer(item)
            return nil unless layer

            acc << layer
          end
        end

        def read_layer(val)
          return nil unless val.is_a?(Hash)

          src = val.transform_keys(&:to_sym)
          pos = read_position(src[:position])
          return nil unless pos && optional_num?(src[:opacity]) && valid_blend?(src[:blendMode])

          apply_optional_mask(src, pos)
        end

        def apply_optional_mask(src, pos)
          mask = src.key?(:mask) && !src[:mask].nil? ? read_mask(src[:mask]) : :absent
          mask.nil? ? nil : finalize_layer(src, pos, mask)
        end

        def read_position(pos)
          return nil unless pos.is_a?(Hash)

          sym = pos.transform_keys(&:to_sym)
          return nil unless finite_num?(sym[:x]) && finite_num?(sym[:y]) &&
                            optional_num?(sym[:width]) && optional_num?(sym[:height])

          sym.slice(:x, :y, :width, :height).compact
        end

        def read_mask(raw)
          return nil unless raw.is_a?(Hash)

          sym = raw.transform_keys(&:to_sym)
          return nil unless finite_num?(sym[:width]) && finite_num?(sym[:height])

          data = read_buffer(sym[:data])
          data ? { data:, width: sym[:width], height: sym[:height] } : nil
        end

        def finalize_layer(src, pos, mask)
          base = src.merge(position: pos)
          mask == :absent ? base.delete(:mask) : (base[:mask] = mask)
          case src[:kind].to_s
          when 'fill' then src[:color].is_a?(String) ? base : nil
          when 'gradient' then valid_gradient?(src[:gradient]) ? base : nil
          when 'image' then finalize_image_layer(base, src[:src])
          end
        end

        def finalize_image_layer(base, raw_src)
          buf = read_buffer(raw_src)
          buf ? base.merge(src: buf) : nil
        end

        def read_buffer(val)
          return val.b if val.is_a?(String)
          return nil unless val.is_a?(Hash)

          sym = val.transform_keys(&:to_sym)
          byte_array?(sym[:type], sym[:data]) ? sym[:data].pack('C*') : nil
        end

        def byte_array?(type, data)
          type == 'Buffer' && data.is_a?(Array) && data.all? { |byte| byte.is_a?(Integer) && byte.between?(0, 255) }
        end

        def valid_gradient?(val)
          return false unless val.is_a?(Hash)

          sym = val.transform_keys(&:to_sym)
          valid_stops?(sym[:stops]) && valid_gradient_coords?(sym)
        end

        def valid_gradient_coords?(sym)
          keys = { 'linear' => %i[x0 y0 x1 y1], 'radial' => %i[cx cy r] }[sym[:type].to_s]
          !keys.nil? && keys.all? { |key| finite_num?(sym[key]) }
        end

        def valid_stops?(stops)
          stops.is_a?(Array) && stops.all? do |item|
            item.is_a?(Hash) && (sym = item.transform_keys(&:to_sym)) &&
              finite_num?(sym[:offset]) && sym[:color].is_a?(String)
          end
        end

        def valid_blend?(val) = val.nil? || BLEND_MODES.include?(val.to_s)
        def finite_num?(val) = val.is_a?(Numeric) && val.finite?
        def optional_num?(val) = val.nil? || finite_num?(val)
        def optional_str?(val) = val.nil? || val.is_a?(String)
      end

      # Request-body parser and document header validator for @molecule/api-image-compositor.
      module CompositorValidator
        CONTENT_TYPES = { 'png' => 'image/png', 'jpeg' => 'image/jpeg', 'webp' => 'image/webp' }.freeze

        module_function

        def parse_request_body(body)
          return { error: 'Request body must be a JSON object' } unless body.is_a?(Hash)

          obj = body.transform_keys(&:to_sym)
          doc_raw = obj[:doc] || obj[:document]
          return { error: 'Request body must contain `doc` (the layered-image document)' } unless doc_raw.is_a?(Hash)

          parse_doc_and_options(doc_raw.transform_keys(&:to_sym), obj[:options])
        end

        def parse_doc_and_options(doc, raw_opts)
          err = validate_doc_header(doc)
          return { error: err } if err

          opts = raw_opts.is_a?(Hash) ? raw_opts.transform_keys(&:to_sym) : {}
          opt_err = validate_options(opts)
          return { error: opt_err } if opt_err

          layers = CompositorLayerValidator.parse_layers(doc[:layers])
          layers ? { doc: doc.merge(layers:), options: opts } : { error: 'doc.layers contains a malformed layer' }
        end

        def validate_doc_header(doc)
          return 'doc.layers must be an array' unless doc[:layers].is_a?(Array)
          return 'doc.width and doc.height must be numbers' unless doc[:width].is_a?(Numeric) &&
                                                                   doc[:height].is_a?(Numeric)
          return nil if valid_dims_and_bg?(doc)

          'doc has invalid dimensions or background'
        end

        def valid_dims_and_bg?(doc)
          CompositorLayerValidator.finite_num?(doc[:width]) &&
            CompositorLayerValidator.finite_num?(doc[:height]) &&
            CompositorLayerValidator.optional_str?(doc[:background])
        end

        def validate_options(opts)
          fmt = opts[:format]
          return 'options.format must be one of: png, jpeg, webp' if !fmt.nil? && !CONTENT_TYPES.key?(fmt.to_s)
          return nil if CompositorLayerValidator.optional_num?(opts[:quality]) &&
                        (opts[:resize].nil? || valid_resize?(opts[:resize]))

          'options has an invalid quality or resize'
        end

        def valid_resize?(val)
          val.is_a?(Hash) && (sym = val.transform_keys(&:to_sym)) &&
            CompositorLayerValidator.optional_num?(sym[:width]) &&
            CompositorLayerValidator.optional_num?(sym[:height])
        end
      end

      # Framework-neutral HTTP handler for @molecule/api-image-compositor.
      module CompositorHandler
        CONTENT_TYPES = CompositorValidator::CONTENT_TYPES
        EXTENSIONS = { 'png' => 'png', 'jpeg' => 'jpg', 'webp' => 'webp' }.freeze

        module_function

        def content_type_for_format(format) = CONTENT_TYPES.fetch(format.to_s)
        def extension_for_format(format) = EXTENSIONS.fetch(format.to_s)

        def create_handler(handler_options = {})
          opts = (handler_options || {}).transform_keys(&:to_sym)
          base_name = opts[:filename] || 'composite'
          ->(req, res) { handle_request(req, res, opts, base_name) }
        end

        def handle_request(req, res, opts, base_name)
          parsed = CompositorValidator.parse_request_body(req.is_a?(Hash) ? (req[:body] || req['body']) : req.body)
          return respond_error(res, parsed[:error]) if parsed[:error]
          return unless run_validator(opts[:validate], parsed[:doc], parsed[:options], res)

          emit_composite(parsed[:doc], parsed[:options], opts[:deps], base_name, res)
        end

        def run_validator(validator, doc, options, res)
          return true unless validator

          validator.call(doc, options)
          true
        rescue StandardError => e
          respond_error(res, e.message.empty? ? 'Validation failed' : e.message)
          false
        end

        def emit_composite(doc, options, deps, base_name, res)
          buffer = Compositor.composite_image(doc, options, deps || {})
          fmt = (options[:format] || 'png').to_s
          res.set_header('Content-Type', content_type_for_format(fmt))
          res.set_header('Content-Disposition', "attachment; filename=\"#{base_name}.#{extension_for_format(fmt)}\"")
          res.set_header('Content-Length', buffer.bytesize.to_s)
          res.set_status(200)
          res.send_buffer(buffer)
        end

        def respond_error(res, message)
          res.set_status(400)
          res.send_json(error: message)
        end
      end
    end
  end
end
