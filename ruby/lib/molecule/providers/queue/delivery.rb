# frozen_string_literal: true

require 'json'
require 'securerandom'

module Molecule
  module Providers
    # Receipts capture a delivery attempt. An old receipt cannot remove a redelivered message.
    Delivery = Data.define(:id, :body, :attributes, :receive_count, :receipt_handle, :sent_timestamp, :settle) do
      def ack = settle.call(:ack)
      def nack = settle.call(:nack)
      def failed = settle.call(:failed)
    end

    # Store immutable JSON snapshots so mutations by a consumer cannot affect retries.
    class StoredMessage
      attr_reader :id, :group, :visible, :expires, :count, :receipt

      def initialize(body:, id: SecureRandom.uuid, attributes: nil, group_id: nil, delay_seconds: 0)
        @id = id
        @group = group_id || ''
        @content = JSON.generate([body, attributes])
        @sent = Time.now
        @visible = @sent + delay_seconds
        @expires = @sent
        @count = 0
      end

      def retained?(now, retention) = !retention || @sent + retention > now
      def leased?(now) = @expires > now

      def release(delay)
        @expires = Time.now
        @visible = @expires + delay
      end

      def lease(now, timeout, &settle)
        @receipt = SecureRandom.uuid
        @count += 1
        @expires = now + timeout
        token = @receipt
        body, attributes = JSON.parse(@content)
        Delivery.new(id, body, attributes, @count, token, @sent, ->(action) { settle.call(self, token, action) })
      end

      def forward(destination)
        body, attributes = JSON.parse(@content)
        destination.send_message(id:, body:, attributes:, group_id: @group)
      end
    end
  end
end
