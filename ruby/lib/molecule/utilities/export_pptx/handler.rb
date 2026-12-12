# frozen_string_literal: true

require_relative 'builder'
require_relative 'validator'

module Molecule
  module Utilities
    module ExportPptx
      # Framework-neutral HTTP handler for POST /export/pptx.
      module Handler
        NO_SRC_ERR = 'Image elements must carry their bytes (`data`). ' \
                     'This handler does not read a `src` path or URL.'

        module_function

        def create_pptx_export_handler(handler_options = {})
          opts = handler_options || {}
          ->(req, res) { handle(req, res, opts) }
        end

        def handle(req, res, handler_options)
          parsed = RequestValidator.parse_request_body(XmlHelpers.fetch(req, :body))
          return send_error(res, parsed[:error]) if parsed[:error]

          deck = parsed[:deck]
          options = parsed[:options]
          return unless preconditions_met?(deck, options, handler_options, res)

          export_opts = options.merge(resolveImage: XmlHelpers.fetch(handler_options, :resolveImage))
          send_pptx(res, DeckBuilder.new(deck, export_opts).build)
        end

        def preconditions_met?(deck, options, handler_options, res)
          if XmlHelpers.fetch(handler_options, :resolveImage).nil? && unresolvable_src?(deck)
            send_error(res, NO_SRC_ERR)
            return false
          end
          custom_validator_passed?(deck, options, XmlHelpers.fetch(handler_options, :validate), res)
        end

        def custom_validator_passed?(deck, options, validator, res)
          return true unless validator

          validator.call(deck, options)
          true
        rescue StandardError => e
          send_error(res, e.message || 'Validation failed')
          false
        end

        def unresolvable_src?(deck)
          (XmlHelpers.fetch(deck, :slides) || []).any? do |slide|
            (XmlHelpers.fetch(slide, :elements) || []).any? do |el|
              XmlHelpers.fetch(el, :kind) == 'image' && !XmlHelpers.fetch(el, :src).nil?
            end
          end
        end

        def send_pptx(res, result)
          disposition = %(attachment; filename="#{encode_filename(result[:filename])}")
          call_res(res, :setHeader, 'Content-Type', result[:contentType])
          call_res(res, :setHeader, 'Content-Disposition', disposition)
          call_res(res, :setHeader, 'Content-Length', result[:buffer].bytesize.to_s)
          call_res(res, :setStatus, 200)
          call_res(res, :sendBuffer, result[:buffer])
        end

        def send_error(res, message)
          call_res(res, :setStatus, 400)
          call_res(res, :sendJson, { 'error' => message })
        end

        def encode_filename(filename)
          filename.to_s.gsub(/[\x00-\x1f"\\]/) do |ch|
            %w[" \\].include?(ch) ? "\\#{ch}" : format('%%%02X', ch.ord)
          end
        end

        def call_res(res, name, *)
          fn = res.is_a?(Hash) ? (res[name] || res[name.to_s]) : nil
          return fn.call(*) if fn

          res.public_send(name, *)
        end
      end
    end
  end
end
