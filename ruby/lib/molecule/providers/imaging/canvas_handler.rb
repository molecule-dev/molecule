# frozen_string_literal: true

require_relative 'canvas_render'

module Molecule
  module Providers
    module Imaging
      # Layer-level schema validator for @molecule/api-canvas-render HTTP requests.
      module CanvasLayerValidator
        ALIGNS = %w[left center right].freeze
        BASELINES = %w[top middle alphabetic bottom].freeze
        BOX_KEYS = %i[x y width height].freeze
        LINE_KEYS = %i[x1 y1 x2 y2].freeze

        SHAPE_CHECKS = {
          'rect' => ->(sym) { all_finite?(sym, BOX_KEYS) && optional_num?(sym[:radius]) },
          'ellipse' => ->(sym) { all_finite?(sym, BOX_KEYS) },
          'line' => ->(sym) { all_finite?(sym, LINE_KEYS) },
          'path' => ->(sym) { sym[:d].is_a?(String) },
          'text' => ->(sym) { valid_text?(sym) }
        }.freeze

        module_function

        def valid_layer?(val, depth)
          return false if depth >= 32 || !val.is_a?(Hash)

          sym = val.transform_keys(&:to_sym)
          return false unless valid_transform?(sym)

          valid_layer_kind?(sym, depth)
        end

        def valid_layer_kind?(sym, depth)
          kind = sym[:kind].to_s
          return valid_group?(sym, depth) if kind == 'group'
          return valid_image?(sym) if kind == 'image'

          valid_style?(sym) && valid_shape_layer?(sym, kind)
        end

        def valid_transform?(sym)
          %i[x y rotation scaleX scaleY opacity].all? { |key| optional_num?(sym[key]) }
        end

        def valid_group?(sym, depth)
          sym[:children].is_a?(Array) && sym[:children].all? { |child| valid_layer?(child, depth + 1) }
        end

        def valid_image?(sym)
          all_finite?(sym, BOX_KEYS) && valid_image_source?(sym)
        end

        def valid_image_source?(sym)
          %i[src data mimeType].all? { |key| optional_str?(sym[key]) } &&
            [sym[:src], sym[:data], sym[:buffer]].compact.length == 1 &&
            (sym[:buffer].nil? || sym[:buffer].is_a?(String))
        end

        def valid_style?(sym)
          optional_str?(sym[:fill]) && optional_str?(sym[:stroke]) && optional_num?(sym[:strokeWidth])
        end

        def valid_shape_layer?(sym, kind)
          check = SHAPE_CHECKS[kind]
          !check.nil? && check.call(sym)
        end

        def valid_text?(sym)
          finite_num?(sym[:x]) && finite_num?(sym[:y]) && sym[:text].is_a?(String) &&
            valid_text_font?(sym) && valid_text_layout?(sym)
        end

        def valid_text_font?(sym)
          weight = sym[:fontWeight]
          optional_str?(sym[:fontFamily]) && optional_num?(sym[:fontSize]) &&
            (weight.nil? || weight.is_a?(String) || finite_num?(weight))
        end

        def valid_text_layout?(sym)
          (sym[:italic].nil? || [true, false].include?(sym[:italic])) &&
            (sym[:align].nil? || ALIGNS.include?(sym[:align].to_s)) &&
            (sym[:baseline].nil? || BASELINES.include?(sym[:baseline].to_s))
        end

        def all_finite?(sym, keys) = keys.all? { |key| finite_num?(sym[key]) }
        def finite_num?(val) = val.is_a?(Numeric) && val.finite?
        def optional_num?(val) = val.nil? || finite_num?(val)
        def optional_str?(val) = val.nil? || val.is_a?(String)
      end

      # Document and options validator for @molecule/api-canvas-render HTTP requests.
      module CanvasValidator
        FORMATS = %w[png svg pdf].freeze

        module_function

        def parse_request_body(body)
          return { error: 'Request body must be a JSON object' } unless body.is_a?(Hash)

          obj = body.transform_keys(&:to_sym)
          doc_raw = obj[:doc] || obj[:document]
          return { error: 'Request body must contain `doc` (the canvas document)' } unless doc_raw.is_a?(Hash)

          validate_body(doc_raw.transform_keys(&:to_sym), obj[:options])
        end

        def validate_body(doc, raw_opts)
          return { error: 'doc.layers must be an array' } unless doc[:layers].is_a?(Array)
          return { error: 'doc.width and doc.height must be numbers' } unless doc[:width].is_a?(Numeric) &&
                                                                              doc[:height].is_a?(Numeric)

          opts = raw_opts.is_a?(Hash) ? raw_opts.transform_keys(&:to_sym) : {}
          err = validate_fields(doc, opts)
          err ? { error: err } : { doc:, options: opts }
        end

        def validate_fields(doc, opts)
          return 'options.format must be one of: png, svg, pdf' unless FORMATS.include?(opts[:format].to_s)
          return 'doc dimensions and background must be valid' unless valid_doc_dims?(doc)
          return 'doc.layers contains a malformed layer' unless valid_layers?(doc[:layers])
          return nil if [opts[:width], opts[:height], opts[:dpi]].all? { |val| CanvasLayerValidator.optional_num?(val) }

          'options.width, options.height and options.dpi must be numbers'
        end

        def valid_doc_dims?(doc)
          CanvasLayerValidator.finite_num?(doc[:width]) &&
            CanvasLayerValidator.finite_num?(doc[:height]) &&
            CanvasLayerValidator.optional_str?(doc[:background])
        end

        def valid_layers?(layers)
          layers.all? { |layer| CanvasLayerValidator.valid_layer?(layer, 0) }
        end
      end

      # Framework-neutral HTTP handler for @molecule/api-canvas-render.
      module CanvasHandler
        FILENAME_RE = /\A[a-zA-Z0-9_.-]+\z/

        module_function

        def create_handler(handler_options = {})
          opts = (handler_options || {}).transform_keys(&:to_sym)
          base_name = opts[:filename] || 'canvas'
          unless FILENAME_RE.match?(base_name)
            raise TypeError, 'The canvas response filename contains invalid characters'
          end

          ->(req, res) { handle_request(req, res, opts, base_name) }
        end

        def handle_request(req, res, opts, base_name)
          parsed = CanvasValidator.parse_request_body(req.is_a?(Hash) ? (req[:body] || req['body']) : req.body)
          return respond_error(res, parsed[:error]) if parsed[:error]
          return unless run_validator(opts[:validate], parsed[:doc], parsed[:options], res)

          emit_result(CanvasRender.render_canvas_document(parsed[:doc], parsed[:options]), base_name, res)
        end

        def run_validator(validator, doc, options, res)
          return true unless validator

          validator.call(doc, options)
          true
        rescue StandardError => e
          respond_error(res, e.message.empty? ? 'Validation failed' : e.message)
          false
        end

        def emit_result(result, base_name, res)
          res.set_header('Content-Type', result[:contentType])
          res.set_header('Content-Disposition', "attachment; filename=\"#{base_name}.#{result[:extension]}\"")
          res.set_header('Content-Length', result[:buffer].bytesize.to_s)
          res.set_status(200)
          res.send_buffer(result[:buffer])
        end

        def respond_error(res, message)
          res.set_status(400)
          res.send_json(error: message)
        end
      end
    end
  end
end
