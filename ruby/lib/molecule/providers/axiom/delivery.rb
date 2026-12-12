# frozen_string_literal: true

require_relative '../event_http'

module Molecule
  module Providers
    class Axiom
      # Ingest endpoints accept newline-delimited documents and can reject a subset of a batch.
      class Delivery
        include EventHTTP

        def initialize(dataset, token, options)
          @url = self.class.url(dataset, options.fetch(:edge_url) { ENV.fetch('AXIOM_EDGE_URL', nil) })
          configure_headers(token, options)
          @timeout = [options.fetch(:timeout_ms, 10_000), 100].max / 1000.0
          @transport = options.fetch(:transport) { method(:post) }
          @base = [1, options.fetch(:retry_base_ms, 500)].max
        end

        def self.url(dataset, edge)
          name = URI.encode_uri_component(dataset.to_s)
          base = edge.to_s.strip.sub(%r{/+\z}, '')
          return "https://api.axiom.co/v1/datasets/#{name}/ingest" if base.empty?
          raise ArgumentError, 'HTTPS required' unless URI(base).is_a?(URI::HTTPS)

          "#{base}/v1/ingest/#{name}"
        end

        def self.retry_after(header)
          value = header.to_s.strip
          delay = if /\A\d+(?:\.\d+)?\z/.match?(value)
                    value.to_f
                  else
                    Time.httpdate(value) - Time.now
                  end
          (delay * 1000).clamp(0, 60_000)
        rescue ArgumentError
          nil
        end

        def send_batch(lines, retries)
          body = lines.join("\n")
          (0..retries).each do |attempt|
            response = request(body)
            code = response&.code.to_i
            return [true, rejected(response.body, lines.size)] if (200..299).cover?(code)
            break if attempt == retries || permanent?(code)

            sleep(delay(response, code, attempt) / 1000.0)
          end
          [false, lines.size]
        end

        private

        def configure_headers(token, options)
          @headers = { 'Authorization' => "Bearer #{token}", 'Content-Type' => 'application/x-ndjson' }
          org = options.fetch(:org_id) { ENV.fetch('AXIOM_ORG_ID', nil) }.to_s.strip
          @headers['X-Axiom-Org-Id'] = org unless org.empty?
        end

        def permanent?(code) = code.positive? && code < 500 && code != 429

        def request(body)
          @transport.call(@url, body, @headers, timeout: @timeout)
        rescue StandardError
          nil
        end

        def delay(response, code, attempt)
          asked = self.class.retry_after(response['Retry-After']) if [429, 503].include?(code)
          asked ? [asked, @base].max : @base * (2**attempt)
        end

        def rejected(body, total)
          failed = JSON.parse(body.to_s)['failed']
          failed.to_f.floor.clamp(0, total)
        rescue StandardError
          0
        end
      end
    end
  end
end
