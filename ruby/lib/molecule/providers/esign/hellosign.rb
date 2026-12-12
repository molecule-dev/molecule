# frozen_string_literal: true

require 'base64'
require 'json'
require 'uri'
require_relative '../../bond'
require_relative '../../http'
require_relative '../../secrets'
require_relative 'hellosign_payload'

module Molecule
  module Providers
    module Esign
      # HelloSign (Dropbox Sign) v3 e-signature provider implementing EsignProvider.
      class HelloSign
        API_BASE = 'https://api.hellosign.com/v3'

        def create_signature_request(input)
          raw = send_by_document_kind(input)
          HelloSignPayload.normalize_request(raw.fetch(:signature_request))
        rescue StandardError => e
          raise sanitize_error(e, 'HelloSign createSignatureRequest failed.')
        end

        def get_signature_request(id)
          res = request_text('GET', "/signature_request/#{URI.encode_uri_component(id)}",
                             'HelloSign get signature_request failed')
          HelloSignPayload.normalize_request(JSON.parse(res, symbolize_names: true).fetch(:signature_request))
        rescue StandardError => e
          raise sanitize_error(e, 'HelloSign getSignatureRequest failed.')
        end

        def cancel_signature_request(id)
          request_text('POST', "/signature_request/cancel/#{URI.encode_uri_component(id)}", 'HelloSign cancel failed')
          nil
        rescue StandardError => e
          raise sanitize_error(e, 'HelloSign cancelSignatureRequest failed.')
        end

        def get_signed_document(id)
          path = "/signature_request/files/#{URI.encode_uri_component(id)}?file_type=pdf"
          request_text('GET', path, 'HelloSign download failed').b
        rescue StandardError => e
          raise sanitize_error(e, 'HelloSign getSignedDocument failed.')
        end

        def process_webhook(_headers, body)
          api_key = require_api_key
          payload = HelloSignWebhook.unwrap_webhook_body(body)
          event = verify_webhook_event(api_key, payload)
          build_webhook_event(payload, event)
        rescue StandardError => e
          raise sanitize_error(e, 'HelloSign processWebhook failed.')
        end

        private

        def require_api_key
          key = ENV.fetch('HELLOSIGN_API_KEY', nil)
          return key unless key.to_s.empty?

          Secrets.register_package('@molecule/api-esign-hellosign')
          raise Secrets.config_not_configured_error('HELLOSIGN_API_KEY', 'e-signature')
        end

        def auth_header = "Basic #{Base64.strict_encode64("#{require_api_key}:")}"

        def send_by_document_kind(input)
          doc = input.fetch(:document)
          return post_multipart(input, doc) if doc.is_a?(String)

          if doc.key?(:templateId)
            return post_json('/signature_request/send_with_template', HelloSignPayload.build_template_json(input, doc))
          end

          post_json('/signature_request/send', HelloSignPayload.build_url_json(input, doc.fetch(:url)))
        end

        def post_json(path, body)
          headers = { 'Authorization' => auth_header, 'Content-Type' => 'application/json' }
          res = Molecule::HTTP.post("#{API_BASE}#{path}", JSON.generate(body), headers:, responseType: 'text')
          JSON.parse(res.fetch(:data), symbolize_names: true)
        rescue Molecule::HTTP::Error => e
          raise "HelloSign #{path} failed: #{e.response[:status]} #{e.response[:data]}"
        end

        def post_multipart(input, content)
          body, content_type = HelloSignPayload.build_multipart(input, content, 'document.pdf')
          headers = { 'Authorization' => auth_header, 'Content-Type' => content_type }
          res = Molecule::HTTP.post("#{API_BASE}/signature_request/send", body, headers:, responseType: 'text')
          JSON.parse(res.fetch(:data), symbolize_names: true)
        rescue Molecule::HTTP::Error => e
          raise "HelloSign /signature_request/send failed: #{e.response[:status]} #{e.response[:data]}"
        end

        def request_text(method, path, label)
          res = Molecule::HTTP.request("#{API_BASE}#{path}", method:,
                                                             headers: { 'Authorization' => auth_header },
                                                             responseType: 'text')
          res.fetch(:data)
        rescue Molecule::HTTP::Error => e
          raise "#{label}: #{e.response[:status]} #{e.response[:data]}"
        end

        def verify_webhook_event(api_key, payload)
          event = payload[:event].is_a?(Hash) ? payload[:event] : {}
          time, type, hash = event.values_at(:event_time, :event_type, :event_hash).map(&:to_s)
          if time.empty? || type.empty? || hash.empty?
            raise 'HelloSign webhook missing event_time/event_type/event_hash.'
          end

          unless HelloSignWebhook.verify_event_hash?(api_key, time, type, hash)
            raise 'HelloSign webhook signature verification failed.'
          end

          event
        end

        def build_webhook_event(payload, event)
          sig_req = payload[:signature_request].is_a?(Hash) ? payload[:signature_request] : {}
          email = HelloSignWebhook.resolve_signer_email(sig_req, event)
          { type: HelloSignWebhook.map_event_type(event[:event_type]),
            signatureRequestId: sig_req[:signature_request_id].to_s,
            raw: payload, signerEmail: email }.compact
        end

        def sanitize_error(error, fallback)
          Bond.logger.error('HelloSign error')
          key = ENV.fetch('HELLOSIGN_API_KEY', nil)
          leaked = !key.to_s.empty? && error.message.include?(key)
          return error if !leaked && error.is_a?(Molecule::Secrets::NotConfigured)

          RuntimeError.new(leaked || error.message.empty? ? fallback : error.message)
        end
      end
    end
  end
end
