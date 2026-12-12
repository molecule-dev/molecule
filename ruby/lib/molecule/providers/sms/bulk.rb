# frozen_string_literal: true

module Molecule
  module Providers
    # Return one ordered result per recipient, even when individual sends raise.
    module SmsBulk
      def send_bulk(messages)
        results = messages.map do |msg|
          send(msg[:to], msg[:message], msg[:options])
        rescue StandardError
          { id: '', status: 'failed', to: msg[:to] }
        end
        failed = results.count { |item| item[:status] == 'failed' }
        { results:, total: messages.size, successful: messages.size - failed, failed: }
      end
    end
  end
end
