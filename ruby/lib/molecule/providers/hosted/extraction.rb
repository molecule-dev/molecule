# frozen_string_literal: true

require 'base64'
require_relative 'bounded'

module Molecule
  module Providers
    module Hosted
      # Preserve binary input, including a partial slice of an image.
      class Ocr < Bounded
        KIND = 'OCR'
        SCOPE = 'ocr'
        LIMIT = 'Images are limited to 8 MB per recognition.'

        def recognize(input, options = {})
          result = request('ocr/recognize', **payload(input, options))
          return result if result[:text].is_a?(String) && result[:pages].is_a?(Array)

          malformed('The service returned an invalid OCR result.')
        end

        private

        def payload(input, options)
          data = input.fetch(:data)
          oversized("The image is #{data.bytesize} bytes. #{LIMIT}") if data.bytesize > MAX_BYTES
          body = input.slice(:mimeType).merge(image: Base64.strict_encode64(data))
          language = options&.fetch(:language, nil)
          body[:language] = language unless language.to_s.empty?
          body
        end
      end

      # Pass only recognized extraction options to the PDF service.
      class DocumentText < Bounded
        SCOPE = 'pdf'
        LIMIT = 'The document is limited to 8 MB and the returned text to 500,000 characters.'

        def extract(input, options = {})
          validate_pdf(input)
          result = request('pdf/to-text', **payload(input, options))
          return result if result[:text].is_a?(String) && result[:pageCount].is_a?(Integer)

          malformed('The service returned no extracted text.', 'upstreamFailed')
        end

        private

        def validate_pdf(input)
          data = input[:data] if input.is_a?(Hash)
          invalid('"data" must be non-empty PDF bytes.') unless data.is_a?(String) && !data.empty?
          oversized("The document is #{data.bytesize} bytes; the limit is #{MAX_BYTES}.") if data.bytesize > MAX_BYTES
        end

        def hint(status)
          return super unless status == 402

          "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, " \
            'or extract text in-process with @molecule/api-document-text-pdfjs.'
        end

        def payload(input, options)
          validate_password(input[:password]) if input.key?(:password)
          validate_options(options)
          selected = input.slice(:password).merge(options.slice(:maxPages, :includePages))
          body = { pdf: Base64.strict_encode64(input[:data]) }
          body[:options] = selected unless selected.empty?
          body
        end

        def validate_password(value)
          invalid('"password" must be non-empty text when given.') unless value.is_a?(String) && !value.empty?
          size = length(value)
          invalid(%("password" is #{size} characters; the limit is 256.)) if size > 256
        end

        def validate_options(options)
          invalid('"options" must be an object.') unless options.is_a?(Hash)
          pages = options.fetch(:maxPages, 1)
          unless pages.is_a?(Integer) && pages.between?(1, 500)
            invalid('"options.maxPages" must be an integer from 1 to 500.')
          end
          return if [true, false].include?(options.fetch(:includePages, false))

          invalid('"options.includePages" must be a boolean.')
        end
      end
    end
  end
end
