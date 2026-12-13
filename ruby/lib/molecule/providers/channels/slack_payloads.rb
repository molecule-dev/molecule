# frozen_string_literal: true

require 'uri'

module Molecule
  module Providers
    module Channels
      # Outbound chat.postMessage builders and inbound event/command normalizers for Slack.
      module SlackPayloads
        private

        def build_post_message_args(to, message)
          args = { channel: to }
          text = field(message, :text)
          args[:text] = text unless text.nil?
          args[:thread_ts] = field(message, :thread_id) if present?(field(message, :thread_id))
          add_rich_blocks(args, message, text)
          add_slack_attachments(args, field(message, :attachments))
          args
        end

        def add_rich_blocks(args, message, text)
          buttons = field(message, :buttons)
          return unless field(message, :kind).to_s == 'rich' && buttons.is_a?(Array) && !buttons.empty?

          blocks = []
          blocks << { type: 'section', text: { type: 'mrkdwn', text: } } if present?(text)
          blocks << { type: 'actions', elements: button_elements(buttons) }
          args[:blocks] = blocks
        end

        def button_elements(buttons)
          buttons.each_with_index.map do |btn, index|
            { type: 'button', text: { type: 'plain_text', text: field(btn, :label) },
              value: field(btn, :value), action_id: "mol_action_#{index}" }
          end
        end

        def add_slack_attachments(args, attachments)
          return unless attachments.is_a?(Array) && !attachments.empty?

          args[:attachments] = attachments.map { |att| to_slack_attachment(att) }
        end

        def to_slack_attachment(attachment)
          slack = {}
          slack[:title] = field(attachment, :filename) if present?(field(attachment, :filename))
          caption = field(attachment, :caption)
          slack[:text] = caption if present?(caption)
          attach_slack_url(slack, attachment)
          slack[:fallback] = caption if present?(caption)
          slack
        end

        def attach_slack_url(slack, attachment)
          url = field(attachment, :url)
          return unless present?(url)

          key = field(attachment, :contentType).to_s.start_with?('image/') ? :image_url : :title_link
          slack[key] = url
        end

        def parse_url_encoded(body)
          body.split('&').each_with_object({}) do |pair, out|
            next if pair.empty?

            key, value = pair.split('=', 2)
            out[URI.decode_www_form_component(key)] = URI.decode_www_form_component(value.to_s)
          end
        end

        def parse_slash_command(fields, payload)
          command = coalesce(field(fields, :command), '/unknown')
          user_id = coalesce(field(fields, :user_id), 'unknown')
          text = coalesce(field(fields, :text), '')
          { from: user_id, channel: 'slack', text: "#{command} #{text}".strip, payload:, receivedAt: Time.now.utc }
        end

        def parse_event_callback(event, payload)
          user = field(event, :user)
          inbound = { from: user.is_a?(String) ? user : 'unknown', channel: 'slack',
                      payload:, receivedAt: event_received_at(event) }
          populate_event_extras(inbound, event)
        end

        def event_received_at(event)
          ts_raw = field(event, :ts)
          ts_raw.is_a?(String) && !ts_raw.empty? ? time_from_ms_float(ts_raw.to_f) : Time.now.utc
        end

        def populate_event_extras(inbound, event)
          text = field(event, :text)
          inbound[:text] = text if text.is_a?(String)
          thread_ts = field(event, :thread_ts)
          inbound[:thread_id] = thread_ts if thread_ts.is_a?(String) && !thread_ts.empty?
          inbound
        end
      end
    end
  end
end
