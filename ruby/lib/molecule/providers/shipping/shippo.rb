# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module Shipping
      # Maps Shippo REST wire objects onto normalized @molecule/api-shipping shapes.
      module ShippoMapper
        STATUSES = {
          'PRE_TRANSIT' => 'pre_transit', 'TRANSIT' => 'in_transit',
          'OUT_FOR_DELIVERY' => 'out_for_delivery', 'DELIVERED' => 'delivered',
          'AVAILABLE_FOR_PICKUP' => 'available_for_pickup', 'RETURNED' => 'return_to_sender',
          'FAILURE' => 'failure', 'CANCELLED' => 'failure', 'ERROR' => 'failure'
        }.freeze

        module_function

        def sanitize(text)
          text.to_s
              .gsub(/shippo_(?:test|live)_[A-Za-z0-9]+/i, '[redacted]')
              .gsub(/ShippoToken\s+[A-Za-z0-9_-]+/i, 'ShippoToken [redacted]')
              .gsub(/Bearer\s+[A-Za-z0-9._-]+/i, 'Bearer [redacted]')
        end

        def num_str(value) = Base.normalize_num(value).to_s

        def map_parcel(parcel)
          { length: num_str(parcel[:length]), width: num_str(parcel[:width]),
            height: num_str(parcel[:height]), distance_unit: parcel[:distanceUnit] || 'in',
            weight: num_str(parcel[:weight]), mass_unit: parcel[:massUnit] || 'lb' }
        end

        def map_status(raw) = STATUSES.fetch(raw.to_s.upcase, 'unknown')

        def map_rate(rate)
          service = rate.dig(:servicelevel, :name) || rate.dig(:servicelevel, :token) || ''
          out = { carrier: rate[:provider].downcase, service:,
                  amount: { amount: rate[:amount], currency: rate[:currency] }, rateId: rate[:object_id] }
          out[:deliveryEstimate] = { businessDays: rate[:estimated_days] } unless rate[:estimated_days].nil?
          out
        end

        def map_event(entry)
          out = { timestamp: Base.parse_timestamp(entry[:status_date]), status: map_status(entry[:status]),
                  description: entry[:status_details] || '' }
          loc = Base.format_location(entry[:location])
          out[:location] = loc if loc
          out
        end

        def map_track(track)
          out = { carrier: track[:carrier].to_s.downcase, trackingNumber: track[:tracking_number] || '',
                  status: map_status(track.dig(:tracking_status, :status)),
                  events: map_history(track[:tracking_history]) }
          eta = track[:eta]
          out[:estimatedDelivery] = { latest: Time.parse(eta).utc } unless eta.to_s.empty?
          out
        end

        def map_history(history)
          (history || []).map { |entry| map_event(entry) }
        end

        def check_transaction_status!(result)
          status = result[:status]
          return if status.to_s.empty? || status.upcase == 'SUCCESS'

          msgs = transaction_messages(result[:messages])
          raise "Shippo transaction failed: #{sanitize(msgs.empty? ? status : msgs.join('; '))}"
        end

        def transaction_messages(raw)
          (raw || []).filter_map { |msg| msg[:text] if msg[:text].is_a?(String) && !msg[:text].empty? }
        end
      end

      # Shippo REST API provider for @molecule/api-shipping-shippo.
      class Shippo
        DEFAULT_API_URL = 'https://api.goshippo.com'
        SUPPORTED_CARRIERS = %w[
          usps ups fedex dhl_express dhl_ecommerce canada_post
          royal_mail australia_post aramex on_trac lasership purolator
        ].freeze

        def list_supported_carriers = SUPPORTED_CARRIERS.dup

        def create_shipment(shipment)
          raise 'createShipment requires at least one parcel.' if shipment[:parcels].empty?

          result = request('/shipments/', method: 'POST', body: JSON.generate(shipment_payload(shipment)))
          { shipmentId: result[:object_id],
            rates: (result[:rates] || []).map { |rate| ShippoMapper.map_rate(rate) } }
        end

        def get_rates(shipment) = create_shipment(shipment).fetch(:rates)

        def create_label(_shipment_id, rate)
          raise 'createLabel requires rate.rateId from a prior getRates() call.' if rate[:rateId].to_s.empty?

          payload = JSON.generate(rate: rate[:rateId], label_file_type: 'PDF', async: false)
          result = request('/transactions/', method: 'POST', body: payload)
          ShippoMapper.check_transaction_status!(result)
          { id: result[:object_id], trackingNumber: result[:tracking_number] || '',
            labelUrl: result[:label_url] || '', carrier: rate[:carrier].downcase,
            service: rate[:service], amount: rate[:amount] }
        end

        def void_label(label_id)
          request('/refunds/', method: 'POST', body: JSON.generate(transaction: label_id, async: false))
          nil
        end

        def track_package(carrier, tracking_number)
          enc_carrier = URI.encode_uri_component(carrier.downcase)
          enc_track = URI.encode_uri_component(tracking_number)
          ShippoMapper.map_track(request("/tracks/#{enc_carrier}/#{enc_track}"))
        end

        private

        def shipment_payload(shipment)
          { address_from: Base.map_address(shipment[:from]),
            address_to: Base.map_address(shipment[:to]),
            parcels: shipment[:parcels].map { |parcel| ShippoMapper.map_parcel(parcel) }, async: false }
        end

        def api_key
          key = ENV.fetch('SHIPPO_API_KEY', nil)
          raise 'SHIPPO_API_KEY is not set. Shipping label and tracking calls will fail.' if key.to_s.empty?

          key
        end

        def api_url
          raw = ENV.fetch('SHIPPO_API_URL', nil)
          (raw.to_s.empty? ? DEFAULT_API_URL : raw).delete_suffix('/')
        end

        def request(path, method: 'GET', body: nil)
          headers = { 'Authorization' => "ShippoToken #{api_key}", 'Accept' => 'application/json' }
          text = Base.execute_request("#{api_url}#{path}", method:, headers:, body:, label: 'Shippo')
          Base.parse_json_body(text, 'Shippo', ShippoMapper.method(:sanitize))
        rescue Base::HttpFailure => e
          raise "Shippo API error (#{e.status}): #{ShippoMapper.sanitize(e.detail)}"
        rescue Base::NetworkFailure => e
          raise "Shippo request failed: #{ShippoMapper.sanitize(e.message)}"
        end
      end
    end
  end
end
