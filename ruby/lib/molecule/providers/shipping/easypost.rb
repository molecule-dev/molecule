# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module Shipping
      # Maps EasyPost REST wire objects onto normalized @molecule/api-shipping shapes.
      module EasyPostMapper
        CM_PER_IN = 2.54
        OZ_PER_LB = 16
        G_PER_OZ = 28.3495
        STATUSES = {
          'pre_transit' => 'pre_transit', 'in_transit' => 'in_transit',
          'out_for_delivery' => 'out_for_delivery', 'delivered' => 'delivered',
          'available_for_pickup' => 'available_for_pickup', 'return_to_sender' => 'return_to_sender',
          'failure' => 'failure', 'cancelled' => 'failure', 'error' => 'failure'
        }.freeze

        module_function

        def sanitize(text)
          text.to_s
              .gsub(/EZ[AT]K[A-Za-z0-9]+/, '[redacted]')
              .gsub(%r{Basic\s+[A-Za-z0-9+/=]+}i, 'Basic [redacted]')
              .gsub(/Bearer\s+[A-Za-z0-9._-]+/i, 'Bearer [redacted]')
        end

        def round4(value) = Base.normalize_num((value * 10_000.0).round / 10_000.0)

        def to_inches(value, unit)
          case unit
          when 'in' then round4(value)
          when 'cm' then round4(value / CM_PER_IN)
          else raise "Unsupported distanceUnit \"#{unit}\"; expected \"in\" or \"cm\"."
          end
        end

        def to_ounces(value, unit)
          case unit
          when 'oz' then round4(value)
          when 'lb' then round4(value * OZ_PER_LB)
          when 'g' then round4(value / G_PER_OZ)
          when 'kg' then round4((value * 1000.0) / G_PER_OZ)
          else raise "Unsupported massUnit \"#{unit}\"; expected \"lb\", \"oz\", \"kg\", or \"g\"."
          end
        end

        def map_parcel(parcel)
          dist = parcel[:distanceUnit].nil? ? 'in' : parcel[:distanceUnit]
          mass = parcel[:massUnit].nil? ? 'lb' : parcel[:massUnit]
          { length: to_inches(parcel[:length], dist), width: to_inches(parcel[:width], dist),
            height: to_inches(parcel[:height], dist), weight: to_ounces(parcel[:weight], mass) }
        end

        def map_status(raw) = STATUSES.fetch(raw.to_s.downcase, 'unknown')

        def map_rate(rate)
          out = { carrier: rate[:carrier].downcase, service: rate[:service],
                  amount: { amount: rate[:rate], currency: rate[:currency] }, rateId: rate[:id] }
          estimate = rate_estimate(rate)
          out[:deliveryEstimate] = estimate unless estimate.empty?
          out
        end

        def rate_estimate(rate)
          days = rate[:delivery_days].nil? ? rate[:est_delivery_days] : rate[:delivery_days]
          latest = rate[:delivery_date].to_s.empty? ? nil : Time.parse(rate[:delivery_date]).utc
          { businessDays: days, latest: }.compact
        end

        def map_tracker(tracker)
          events = (tracker[:tracking_details] || []).map { |detail| map_event(detail) }
          out = { carrier: tracker[:carrier].downcase, trackingNumber: tracker[:tracking_code],
                  status: map_status(tracker[:status]), events: }
          est = tracker[:est_delivery_date]
          out[:estimatedDelivery] = { latest: Time.parse(est).utc } unless est.to_s.empty?
          out
        end

        def map_event(detail)
          out = { timestamp: Base.parse_timestamp(detail[:datetime]), status: map_status(detail[:status]),
                  description: detail[:message] || '' }
          loc = Base.format_location(detail[:tracking_location])
          out[:location] = loc if loc
          out
        end

        def map_label(result, rate)
          selected = result[:selected_rate]
          carrier, service, amount = label_rate_fields(selected, rate)
          { id: result[:id], trackingNumber: result[:tracking_code] || '',
            labelUrl: result.dig(:postage_label, :label_url) || '', carrier:, service:, amount: }
        end

        def label_rate_fields(selected, rate)
          return [rate[:carrier].downcase, rate[:service], rate[:amount]] unless selected

          [selected[:carrier].downcase, selected[:service],
           { amount: selected[:rate], currency: selected[:currency] }]
        end
      end

      # EasyPost REST API provider for @molecule/api-shipping-easypost.
      class EasyPost
        DEFAULT_API_URL = 'https://api.easypost.com/v2'
        SUPPORTED_CARRIERS = %w[
          usps ups fedex dhl_express dhl_ecommerce canada_post
          royal_mail australia_post aramex on_trac lasership amazon_mws
        ].freeze

        def list_supported_carriers = SUPPORTED_CARRIERS.dup

        def create_shipment(shipment)
          validate_parcels!(shipment[:parcels])
          result = request('/shipments', method: 'POST', body: JSON.generate(shipment_payload(shipment)))
          { shipmentId: result[:id], rates: result[:rates].map { |rate| EasyPostMapper.map_rate(rate) } }
        end

        def get_rates(shipment) = create_shipment(shipment).fetch(:rates)

        def create_label(shipment_id, rate)
          raise 'createLabel requires rate.rateId from a prior getRates() call.' if rate[:rateId].to_s.empty?

          payload = JSON.generate(rate: { id: rate[:rateId] })
          result = request("/shipments/#{shipment_id}/buy", method: 'POST', body: payload)
          EasyPostMapper.map_label(result, rate)
        end

        def void_label(label_id)
          request("/shipments/#{label_id}/refund", method: 'POST')
          nil
        end

        def track_package(carrier, tracking_number)
          payload = JSON.generate(tracker: { carrier:, tracking_code: tracking_number })
          EasyPostMapper.map_tracker(request('/trackers', method: 'POST', body: payload))
        end

        private

        def shipment_payload(shipment)
          { shipment: { to_address: Base.map_address(shipment[:to]),
                        from_address: Base.map_address(shipment[:from]),
                        parcel: EasyPostMapper.map_parcel(shipment[:parcels][0]) } }
        end

        def validate_parcels!(parcels)
          raise 'createShipment requires at least one parcel.' if parcels.empty?
          return if parcels.length == 1

          raise "@molecule/api-shipping-easypost supports a single parcel per shipment; got #{parcels.length}. " \
                'An EasyPost shipment accepts exactly one parcel — send each parcel as its own shipment, or use ' \
                '@molecule/api-shipping-shippo, which quotes multi-piece shipments.'
        end

        def api_key
          key = ENV.fetch('EASYPOST_API_KEY', nil)
          raise 'EASYPOST_API_KEY is not set. Shipping label and tracking calls will fail.' if key.to_s.empty?

          key
        end

        def api_url
          raw = ENV.fetch('EASYPOST_API_URL', nil)
          (raw.to_s.empty? ? DEFAULT_API_URL : raw).delete_suffix('/')
        end

        def request(path, method: 'GET', body: nil)
          auth = Base64.strict_encode64("#{api_key}:")
          headers = { 'Authorization' => "Basic #{auth}", 'Accept' => 'application/json' }
          text = Base.execute_request("#{api_url}#{path}", method:, headers:, body:, label: 'EasyPost')
          Base.parse_json_body(text, 'EasyPost', EasyPostMapper.method(:sanitize))
        rescue Base::HttpFailure => e
          raise "EasyPost API error (#{e.status}): #{EasyPostMapper.sanitize(e.detail)}"
        rescue Base::NetworkFailure => e
          raise "EasyPost request failed: #{EasyPostMapper.sanitize(e.message)}"
        end
      end
    end
  end
end
