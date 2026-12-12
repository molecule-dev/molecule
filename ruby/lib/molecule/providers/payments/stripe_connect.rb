# frozen_string_literal: true

require_relative '../../analytics'
require_relative '../../bond'
require_relative 'stripe_http'

module Molecule
  module Providers
    module Payments
      # Stripe Connect helpers for onboarding, transfers, payouts and Connect webhooks.
      module StripeConnect
        CONNECT_EVENT_TYPES = %w[account.updated payout.created transfer.created application_fee.refunded].freeze

        def create_connected_account(**params)
          body = { type: params.fetch(:type), country: params.fetch(:country), email: params.fetch(:email),
                   business_profile: map_business_profile(params[:businessProfile]),
                   metadata: params[:metadata] }.compact
          account = StripeHttp.request('POST', '/v1/accounts', params: body, idempotency_key: params[:idempotencyKey])
          { id: account[:id] }
        rescue StandardError => e
          report_connect_failure('createConnectedAccount', e)
        end

        def create_account_link(**params)
          body = { account: params.fetch(:accountId), return_url: params.fetch(:returnUrl),
                   refresh_url: params.fetch(:refreshUrl), type: params.fetch(:type) }
          link = StripeHttp.request('POST', '/v1/account_links', params: body, idempotency_key: params[:idempotencyKey])
          { url: link[:url], expiresAt: link[:expires_at] }
        rescue StandardError => e
          report_connect_failure('createAccountLink', e)
        end

        def create_transfer(**params)
          body = { amount: params.fetch(:amount), currency: params.fetch(:currency),
                   destination: params.fetch(:destination), source_transaction: params[:sourceTransaction],
                   transfer_group: params[:transferGroup], metadata: params[:metadata] }.compact
          tr = StripeHttp.request('POST', '/v1/transfers', params: body, idempotency_key: params[:idempotencyKey])
          format_transfer(tr)
        rescue StandardError => e
          report_connect_failure('createTransfer', e)
        end

        def create_payout(**params)
          body = { amount: params.fetch(:amount), currency: params.fetch(:currency),
                   method: params[:method], metadata: params[:metadata] }.compact
          po = StripeHttp.request('POST', '/v1/payouts', params: body,
                                                         idempotency_key: params[:idempotencyKey],
                                                         stripe_account: params.fetch(:accountId))
          { id: po[:id], amount: po[:amount], currency: po[:currency], status: po[:status],
            arrivalDate: po[:arrival_date] }
        rescue StandardError => e
          report_connect_failure('createPayout', e)
        end

        def get_account_status(account_id)
          acct = StripeHttp.request('GET', "/v1/accounts/#{URI.encode_uri_component(account_id)}")
          due = acct.dig(:requirements, :currently_due) || []
          { id: acct[:id], chargesEnabled: acct[:charges_enabled] == true,
            payoutsEnabled: acct[:payouts_enabled] == true, requirementsCurrent: due.empty?,
            type: acct[:type], currentlyDue: due.dup }.compact
        rescue StandardError => e
          report_connect_failure('getAccountStatus', e)
        end

        def process_connect_webhook(headers, body, now: Time.now.to_i)
          signature = read_connect_header(headers, 'stripe-signature')
          raise 'Missing stripe-signature header' if signature.to_s.empty?

          secret = ENV.fetch('STRIPE_CONNECT_WEBHOOK_SECRET', nil)
          verified = StripeHttp.verify_webhook_signature(body, signature, secret, now:)
          build_connect_event(verified, read_connect_header(headers, 'stripe-account'))
        end

        private

        def report_connect_failure(operation, error)
          Molecule::Analytics.track_bond_failure(bond: 'payments-stripe-connect', operation:, error:)
          Bond.logger.error("Error in Stripe Connect #{operation}")
          raise error
        end

        def map_business_profile(profile)
          return nil unless profile.is_a?(Hash)

          { name: profile[:name], url: profile[:url], product_description: profile[:productDescription],
            support_email: profile[:supportEmail], support_phone: profile[:supportPhone],
            mcc: profile[:mcc] }.compact
        end

        def format_transfer(transfer)
          dest = transfer[:destination].is_a?(String) ? transfer[:destination] : transfer.dig(:destination, :id).to_s
          { id: transfer[:id], amount: transfer[:amount], currency: transfer[:currency],
            destination: dest, transferGroup: transfer[:transfer_group] }.compact
        end

        def read_connect_header(headers, name)
          return nil unless headers.is_a?(Hash)

          _, value = headers.find { |key, _| key.to_s.downcase == name }
          value.is_a?(Array) ? value.first : value
        end

        def build_connect_event(verified, account_header)
          raw_type = verified[:type]
          data = verified.dig(:data, :object) || {}
          type = CONNECT_EVENT_TYPES.include?(raw_type) ? raw_type : 'unknown'
          account_id = account_header || (data[:account] if data[:account].is_a?(String))
          { type:, rawType: raw_type, resourceId: data[:id].is_a?(String) ? data[:id] : nil,
            accountId: account_id, data: }.compact
        end
      end
    end
  end
end
