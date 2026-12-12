# frozen_string_literal: true

module Molecule
  module Providers
    class PaymentsCapture
      # Hosted checkout and UTC billing intervals.
      module Checkout
        private

        def checkout(attrs)
          session = @records[:checkoutSessions].find do |item|
            item[:status] == 'open' && item.slice(*attrs.keys) == attrs && now - item[:createdAt] < 300_000
          end
          session ||= start_session(attrs)
          { updated: false, checkoutUrl: session[:url] }
        end

        def start_session(attrs)
          id = ledger.next_id('cs')
          urls = Molecule::Payments.resolve_checkout_redirect_urls(provider: provider_name, session_id_token: id)
          session = attrs.merge(id: id, customerId: customer(attrs[:userId], create: true), status: 'open',
                                url: urls[:successUrl], successUrl: urls[:successUrl], cancelUrl: urls[:cancelUrl],
                                createdAt: now)
          @records[:checkoutSessions] << session
          complete_checkout(id) if @options.fetch(:auto_complete_checkout, true)
          session
        end

        def subscribe(session)
          start = seconds
          sub = session.slice(:customerId, :userId, :priceId, :productId, :quantity)
          sub.merge!(id: ledger.next_id('sub'), itemId: ledger.next_id('si'), status: 'active',
                     currentPeriodStart: start, currentPeriodEnd: period_end(start, sub[:priceId]),
                     cancelAtPeriodEnd: false, canceledAt: nil, createdAt: now)
          @records[:subscriptions] << sub
          sub
        end

        def period_end(start, price)
          date = Time.at(start).utc
          case @catalog.dig(price, :interval)
          when 'day' then start + 86_400
          when 'week' then start + 604_800
          when 'year' then roll_month(date, 12)
          else
            roll_month(date, 1)
          end
        end

        def roll_month(date, count)
          year, month = ((date.year * 12) + date.month + count - 1).divmod(12)
          Time.utc(year, month + 1, date.day, date.hour, date.min, date.sec).to_i
        end
      end

      # Recurring charges and refunds.
      module Subscriptions
        include Checkout

        TERMINAL = %w[canceled incomplete_expired].freeze

        def update_subscription(**params)
          result = update_price(params.fetch(:userId), params[:newProductId], [1, (params[:quantity] || 1).floor].max)
          log('updateSubscription', params, result || false)
          result || { updated: false }
        end

        def complete_checkout(id, outcome: 'paid')
          session = fetch_record(:checkoutSessions, id, 'checkout session')
          ensure_state(session, 'Checkout session', 'open')
          if outcome == 'declined'
            session[:status] = 'expired'
          else
            sub = subscribe(session)
            session.merge!(status: 'complete', subscriptionId: sub[:id])
          end
          copy(session)
        end

        def verify_subscription(id)
          checkout = id.start_with?('cs_')
          actual = checkout ? find(:checkoutSessions, id)&.dig(:subscriptionId) : id
          sub = settle(find(:subscriptions, actual))
          result = verified(sub, checkout) if active?(sub) && sub[:currentPeriodEnd] * 1000 > now
          log('verifySubscription', { subscriptionId: id }, result)
        end

        def cancel_subscription(**params)
          sub = latest(params.fetch(:userId))
          allowed = !sub.nil? && !TERMINAL.include?(sub[:status])
          sub[:cancelAtPeriodEnd] = true if allowed
          log('cancelSubscription', params, allowed)
        end

        def renew_subscription(id)
          sub = subscription(id)
          if TERMINAL.include?(sub[:status])
            raise Error.new(:invalidState, %(Subscription "#{id}" is #{sub[:status]} and cannot renew.))
          end

          advance(sub, 'active')
        end

        def fail_renewal(id)
          sub = subscription(id)
          unless active?(sub)
            raise Error.new(:invalidState,
                            %(Subscription "#{id}" is #{sub[:status]}; only an active subscription can fail a renewal.))
          end

          advance(sub, 'past_due')
        end

        private

        def ensure_state(item, label, status)
          return if item[:status] == status

          raise Error.new(:invalidState, %(#{label} "#{item[:id]}" is already #{item[:status]}.))
        end

        def active?(sub) = sub && Molecule::Payments.active_status?(sub[:status])

        def settle(sub)
          if sub && sub[:cancelAtPeriodEnd] && sub[:status] != 'canceled' && seconds >= sub[:currentPeriodEnd]
            sub.merge!(status: 'canceled', canceledAt: sub[:currentPeriodEnd])
          end
          sub
        end

        def subscription(id) = settle(fetch_record(:subscriptions, id, 'subscription'))
        def latest(user) = settle(@records[:subscriptions].reverse_each.find { |sub| sub[:userId] == user })

        def allowed_price?(price)
          !price.to_s.empty? && (!@options[:strict_catalog] || @catalog.key?(price))
        end

        def update_price(user, price, quantity)
          return unless allowed_price?(price)

          attrs = { userId: user, priceId: price, quantity: quantity,
                    productId: @catalog.dig(price, :productId) || price }
          sub = latest(user)
          return checkout(attrs) if !sub || TERMINAL.include?(sub[:status])
          return unless active?(sub)

          { updated: true, subscription: details(sub.merge!(attrs)) }
        end

        def advance(sub, status)
          start = sub[:currentPeriodEnd]
          copy(sub.merge!(status: status, currentPeriodStart: start,
                          currentPeriodEnd: period_end(start, sub[:priceId])))
        end

        def details(sub)
          { expiresAt: Time.at(sub[:currentPeriodEnd]).utc.iso8601(3), autoRenews: !sub[:cancelAtPeriodEnd] }
        end

        def verified(sub, checkout)
          data = { customerId: sub[:customerId], subscriptionId: sub[:id], viaCheckoutSession: checkout }
          details(sub).merge(sub.slice(:productId, :priceId), transactionId: sub[:id], data: data)
        end
      end
    end
  end
end
