# frozen_string_literal: true

require_relative 'xml_helpers'

module Molecule
  module Utilities
    module ExportPptx
      # Slide-element schema validators for PPTX HTTP handler inputs.
      module ElementValidator
        ALIGNS = %w[left center right justify].freeze
        VALIGNS = %w[top middle bottom].freeze
        SHAPES = %w[rect roundedRect ellipse line].freeze
        CHARTS = %w[bar line pie].freeze

        KIND_VALIDATORS = {
          'text' => :valid_text?, 'image' => :valid_image?,
          'shape' => :valid_shape?, 'chart' => :valid_chart?
        }.freeze

        module_function

        def valid_element?(val)
          return false unless val.is_a?(Hash) && %i[x y w h].all? { |k| finite_number?(XmlHelpers.fetch(val, k)) }

          validator = KIND_VALIDATORS[XmlHelpers.fetch(val, :kind)]
          validator ? send(validator, val) : false
        end

        def valid_text?(val)
          XmlHelpers.fetch(val, :body).is_a?(String) &&
            %i[fontFace color].all? { |k| optional_string?(XmlHelpers.fetch(val, k)) } &&
            optional_number?(XmlHelpers.fetch(val, :fontSize)) &&
            %i[bold italic underline].all? { |k| optional_bool?(XmlHelpers.fetch(val, k)) } &&
            valid_alignments?(val)
        end

        def valid_alignments?(val)
          align = XmlHelpers.fetch(val, :align)
          valign = XmlHelpers.fetch(val, :valign)
          (align.nil? || ALIGNS.include?(align)) && (valign.nil? || VALIGNS.include?(valign))
        end

        def valid_image?(val)
          %i[src data mimeType altText].all? { |k| optional_string?(XmlHelpers.fetch(val, k)) } &&
            optional_string?(XmlHelpers.fetch(val, :buffer))
        end

        def valid_shape?(val)
          SHAPES.include?(XmlHelpers.fetch(val, :shape)) &&
            %i[fill line].all? { |k| optional_string?(XmlHelpers.fetch(val, k)) } &&
            %i[lineWidth rectRadius].all? { |k| optional_number?(XmlHelpers.fetch(val, k)) }
        end

        def valid_chart?(val)
          series = XmlHelpers.fetch(val, :series)
          CHARTS.include?(XmlHelpers.fetch(val, :chart)) &&
            optional_string?(XmlHelpers.fetch(val, :title)) &&
            optional_bool?(XmlHelpers.fetch(val, :showLegend)) &&
            series.is_a?(Array) && series.all? { |ser| valid_series?(ser) }
        end

        def valid_series?(ser)
          data = XmlHelpers.fetch(ser, :data)
          ser.is_a?(Hash) && XmlHelpers.fetch(ser, :name).is_a?(String) &&
            data.is_a?(Array) && data.all? { |pt| valid_point?(pt) }
        end

        def valid_point?(point)
          point.is_a?(Hash) && XmlHelpers.fetch(point, :label).is_a?(String) &&
            finite_number?(XmlHelpers.fetch(point, :value))
        end

        def finite_number?(val)
          val.is_a?(Numeric) && val.finite?
        end

        def optional_number?(val)
          val.nil? || finite_number?(val)
        end

        def optional_string?(val)
          val.nil? || val.is_a?(String)
        end

        def optional_bool?(val)
          val.nil? || val == true || val == false
        end
      end

      # Request-body parser and validator for PPTX export HTTP endpoints.
      module RequestValidator
        module_function

        def parse_request_body(body)
          return { error: 'Request body must be a JSON object' } unless body.is_a?(Hash)

          envelope = (body.key?(:deck) || body.key?('deck')) && XmlHelpers.fetch(body, :deck).is_a?(Hash)
          source = envelope ? XmlHelpers.fetch(body, :deck) : body
          validate_deck_source(source, body, envelope)
        end

        def validate_deck_source(source, body, envelope)
          slides = XmlHelpers.fetch(source, :slides)
          return { error: slides_error(envelope) } unless slides.is_a?(Array)

          checked_slides = parse_slides(slides)
          return checked_slides if checked_slides.is_a?(Hash)

          validate_metadata_and_options(source, body, envelope, checked_slides)
        end

        def slides_error(envelope)
          envelope ? 'deck.slides must be an array' : 'Request body must contain `slides` (or `deck.slides`)'
        end

        def parse_slides(raw_slides)
          raw_slides.map do |raw|
            return { error: 'deck.slides contains a malformed slide' } unless raw.is_a?(Hash)
            return { error: 'deck.slides contains a malformed slide or element' } unless valid_slide?(raw)

            raw.merge(elements: XmlHelpers.fetch(raw, :elements) || [])
          end
        end

        def valid_slide?(raw)
          elements = XmlHelpers.fetch(raw, :elements) || []
          elements.is_a?(Array) && elements.all? { |el| ElementValidator.valid_element?(el) } &&
            valid_slide_meta?(raw)
        end

        def valid_slide_meta?(raw)
          layout = XmlHelpers.fetch(raw, :layout)
          (layout.nil? || %w[standard widescreen].include?(layout)) &&
            %i[background notes].all? { |k| ElementValidator.optional_string?(XmlHelpers.fetch(raw, k)) }
        end

        def validate_metadata_and_options(source, body, envelope, slides)
          meta = %i[title author subject company].map { |k| XmlHelpers.fetch(source, k) }
          unless meta.all? { |v| ElementValidator.optional_string?(v) }
            return { error: 'deck metadata must be strings' }
          end

          filename = extract_filename(body, envelope)
          return { error: 'options.filename must be a string' } unless ElementValidator.optional_string?(filename)

          { deck: source.merge(slides:), options: filename.nil? ? {} : { filename: } }
        end

        def extract_filename(body, envelope)
          opts_hash = envelope ? XmlHelpers.fetch(body, :options) : nil
          opts_hash.is_a?(Hash) ? XmlHelpers.fetch(opts_hash, :filename) : nil
        end
      end
    end
  end
end
