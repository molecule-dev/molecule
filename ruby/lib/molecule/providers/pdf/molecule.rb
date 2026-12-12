# frozen_string_literal: true

require 'base64'
require 'json'
require 'uri'
require_relative '../../http'
require_relative 'document'

module Molecule
  module Providers
    # PDF generation, manipulation, and hosted PDF providers.
    module Pdf
      DEFAULT_SERVICES_URL = 'https://api.molecule.dev/api/v1/services'

      PDF_SERVICE_LIMITS = {
        maxHtmlChars: 2_000_000,
        maxDocumentBytes: 8 * 1024 * 1024,
        maxMergeInputs: 20,
        maxMergeTotalBytes: 24 * 1024 * 1024,
        maxWatermarkTextChars: 200
      }.freeze

      # Error raised for a refused or failed hosted PDF service call.
      class MoleculeServiceError < StandardError
        attr_reader :status, :error_key

        def initialize(message, status, error_key = nil)
          @status = status
          @error_key = error_key
          super(message)
        end
      end

      # URL and input validation for @molecule/api-pdf-molecule.
      module MoleculeValidation
        HINTS = {
          401 => 'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or ' \
                 '"broker:pdf" scope, and not revoked.',
          402 => "The molecule project's owner has used the included allowance. Enable usage billing on " \
                 'molecule.dev, or bond your own PDF provider (e.g. @molecule/api-pdf-puppeteer).',
          413 => 'HTML is limited to 2,000,000 characters, documents to 8 MB, merges to 20 documents.',
          429 => 'Too many requests for this project right now. Slow down and retry.',
          503 => 'molecule.dev has paused this service briefly. Retry after the Retry-After delay.'
        }.freeze

        module_function

        def resolve_services_url(raw)
          trimmed = raw.to_s.sub(%r{/+\z}, '')
          parsed = parse_absolute_url(raw, trimmed)
          return trimmed if parsed.scheme == 'https' || (parsed.scheme == 'http' && private_http_host?(parsed.hostname))

          raise ArgumentError, insecure_url_message(raw)
        end

        def parse_absolute_url(raw, trimmed)
          parsed = URI.parse(trimmed)
          return parsed if parsed.scheme && parsed.host

          raise URI::InvalidURIError
        rescue URI::InvalidURIError
          raise ArgumentError, "Invalid MOLECULE_SERVICES_URL \"#{raw}\" — it must be an absolute https URL " \
                               "(default #{DEFAULT_SERVICES_URL})."
        end

        def insecure_url_message(raw)
          "MOLECULE_SERVICES_URL \"#{raw}\" must use https: the project API key is sent as a Bearer token on " \
            'every request and must not cross the public internet in cleartext. ' \
            "Point it at #{DEFAULT_SERVICES_URL} or a private https endpoint; only loopback and private-network " \
            '(RFC 1918 / *.docker.internal) http is allowed, for a local services instance or an in-sandbox app ' \
            'reaching its own platform.'
        end

        def private_http_host?(raw_host)
          host = raw_host.to_s.downcase
          return true if loopback_or_docker?(host)

          rfc1918?(host)
        end

        def loopback_or_docker?(host)
          %w[localhost [::1] ::1 host.docker.internal].include?(host) ||
            host.start_with?('127.') || host.end_with?('.docker.internal')
        end

        def rfc1918?(host)
          match = host.match(/\A(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\z/)
          return false unless match

          octets = match.captures.map(&:to_i)
          return false if octets.any? { |num| num > 255 }

          private_ipv4_octets?(octets)
        end

        def private_ipv4_octets?(octets)
          octets[0] == 10 || (octets[0] == 172 && octets[1].between?(16, 31)) ||
            (octets[0] == 192 && octets[1] == 168)
        end

        def utf16_length(str) = str.encode('UTF-16LE').bytesize / 2
        def invalid(msg) = raise(MoleculeServiceError.new(msg, 400, 'hostedServices.error.invalidInput'))
        def oversized(msg) = raise(MoleculeServiceError.new(msg, 413, 'hostedServices.error.inputTooLarge'))

        def validate_html(html)
          invalid('"html" must be non-empty text.') unless html.is_a?(String) && !html.empty?
          len = utf16_length(html)
          limit = PDF_SERVICE_LIMITS[:maxHtmlChars]
          oversized("The HTML is #{len} characters; the limit is #{limit}.") if len > limit
        end

        def validate_merge(pdfs)
          invalid('"pdfs" must be a non-empty array of PDF buffers.') unless pdfs.is_a?(Array) && !pdfs.empty?
          max_in = PDF_SERVICE_LIMITS[:maxMergeInputs]
          oversized("#{pdfs.length} documents is over the limit of #{max_in}.") if pdfs.length > max_in
          total = pdfs.sum { |pdf| validate_merge_entry(pdf) }
          max_tot = PDF_SERVICE_LIMITS[:maxMergeTotalBytes]
          oversized("The merge totals #{total} bytes; the limit is #{max_tot}.") if total > max_tot
        end

        def validate_merge_entry(pdf)
          invalid('Every entry of "pdfs" must be non-empty PDF bytes.') unless pdf.is_a?(String) && !pdf.empty?
          max_doc = PDF_SERVICE_LIMITS[:maxDocumentBytes]
          if pdf.bytesize > max_doc
            oversized("A document is #{pdf.bytesize} bytes; the per-document limit is #{max_doc}.")
          end
          pdf.bytesize
        end

        def validate_watermark(pdf, text)
          validate_pdf_bytes(pdf)
          max_chars = PDF_SERVICE_LIMITS[:maxWatermarkTextChars]
          return if text.is_a?(String) && !text.strip.empty? && utf16_length(text) <= max_chars

          invalid("\"text\" must be 1-#{max_chars} characters.")
        end

        def validate_pdf_bytes(pdf)
          invalid('"pdf" must be non-empty PDF bytes.') unless pdf.is_a?(String) && !pdf.empty?
          max_doc = PDF_SERVICE_LIMITS[:maxDocumentBytes]
          oversized("The document is #{pdf.bytesize} bytes; the limit is #{max_doc}.") if pdf.bytesize > max_doc
        end
      end

      # PDF provider backed by molecule.dev's hosted PDF service with local metadata reads.
      class MoleculePdfProvider
        MISSING_KEY = 'MOLECULE_API_KEY is not set. Create a project API key on molecule.dev ' \
                      '(or with `mlcl apikey create`) and put it in the API .env.'

        def initialize(config = {})
          @api_key = fetch_opt(config, :apiKey) { ENV.fetch('MOLECULE_API_KEY', '') }
          raw_url = fetch_opt(config, :servicesUrl) { ENV.fetch('MOLECULE_SERVICES_URL', DEFAULT_SERVICES_URL) }
          @services_url = MoleculeValidation.resolve_services_url(raw_url)
          @timeout_ms = fetch_opt(config, :timeoutMs) { 60_000 }
        end

        def name = 'molecule'

        def render(html, options = :absent)
          MoleculeValidation.validate_html(html)
          body = { html: }
          body[:options] = options unless options == :absent || options.nil?
          request('pdf/from-html', body)
        end

        def from_html(html, options = :absent)
          Base64.decode64(render(html, options).fetch(:data))
        end

        def from_template(*)
          MoleculeValidation.invalid(
            'The hosted PDF service does not serve template interpolation — build the HTML yourself ' \
            '(HTML-escape every interpolated value) and call fromHTML.'
          )
        end

        def merge(pdfs)
          MoleculeValidation.validate_merge(pdfs)
          result = request('pdf/merge', pdfs: pdfs.map { |pdf| Base64.strict_encode64(pdf.b) })
          Base64.decode64(result.fetch(:data))
        end

        def add_watermark(pdf, text, options = :absent)
          MoleculeValidation.validate_watermark(pdf, text)
          body = { pdf: Base64.strict_encode64(pdf.b), text: }
          body[:options] = options unless options == :absent || options.nil?
          Base64.decode64(request('pdf/watermark', body).fetch(:data))
        end

        def get_page_count(pdf) = Document.new(pdf).page_count

        def get_metadata(pdf)
          Document.new(pdf).metadata.slice(:pageCount, :title, :author, :subject, :creator,
                                           :creationDate, :modificationDate)
        end

        private

        def fetch_opt(config, key, &default)
          return config[key] if config.key?(key) && !config[key].nil?
          return config[key.to_s] if config.key?(key.to_s) && !config[key.to_s].nil?

          default.call
        end

        def request(path, body)
          raise MoleculeServiceError.new(MISSING_KEY, 401, 'hostedServices.error.tokenInvalid') if @api_key.empty?

          response = post_request(path, body)
          data = parse_response(response)
          status = response.fetch(:status)
          return data if status.between?(200, 299)

          raise_http_error(path, status, data)
        end

        def post_request(path, body)
          headers = { 'authorization' => "Bearer #{@api_key}", 'content-type' => 'application/json' }
          Molecule::HTTP.post("#{@services_url}/#{path}", body, headers:, timeout: @timeout_ms,
                                                                responseType: 'text', redirect: 'error')
        rescue Molecule::HTTP::Error => e
          raise unless e.response

          e.response
        end

        def parse_response(response)
          raw = response.fetch(:data).to_s
          raw.empty? ? {} : JSON.parse(raw, symbolize_names: true)
        rescue JSON::ParserError
          raise MoleculeServiceError.new("molecule.dev returned #{response[:status]} with a non-JSON body.",
                                         response[:status])
        end

        def raise_http_error(path, status, data)
          hint = MoleculeValidation::HINTS[status]
          suffix = hint ? " #{hint}" : ''
          msg = "molecule.dev #{path} failed (#{status}): #{data[:error] || 'error'}#{suffix}"
          raise MoleculeServiceError.new(msg, status, data[:errorKey])
        end
      end

      module_function

      def create_molecule_provider(config = {})
        MoleculePdfProvider.new(config)
      end
    end
  end
end
