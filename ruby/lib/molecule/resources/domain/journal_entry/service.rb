# frozen_string_literal: true

require 'json'
require 'time'
require_relative '../../../encryption'
require_relative '../../../logger'
require_relative '../support'
require_relative 'schema'

module Molecule
  module Resources
    module Domain
      module JournalEntry
        DAY_SECONDS = 86_400
        ELLIPSIS = [0x2026].pack('U').freeze
        EM_DASH = [0x2014].pack('U').freeze
        BULLET = [0x2022].pack('U').freeze

        # Export serialization helpers matching journal-entry/src/service.ts.
        module Export
          CSV_HEADERS = %w[id date title mood tags word_count body].freeze

          module_function

          def csv_escape(val)
            str = val.nil? ? '' : val.to_s
            /[",\n\r]/.match?(str) ? %("#{str.gsub('"', '""')}") : str
          end

          def format_export(records, fmt)
            case fmt.to_s
            when 'json' then format_json(records)
            when 'csv' then format_csv(records)
            else format_txt(records)
            end
          end

          def format_json(records)
            body = JSON.pretty_generate({ 'exported_at' => Support.iso_now, 'records' => records })
            { 'contentType' => 'application/json; charset=utf-8', 'body' => body }
          end

          def format_csv(records)
            lines = [CSV_HEADERS.join(',')]
            records.each { |rec| lines << csv_row(rec) }
            { 'contentType' => 'text/csv; charset=utf-8', 'body' => lines.join("\n") }
          end

          def csv_row(rec)
            cols = [rec['id'], rec['date'], rec['title'], rec['mood'],
                    Array(rec['tags']).join('|'), rec['word_count'].to_s, rec['body']]
            cols.map { |c| csv_escape(c) }.join(',')
          end

          def format_txt(records)
            out = ["Journal export #{EM_DASH} #{Support.iso_now}", '']
            records.each { |rec| append_txt_record(out, rec) }
            { 'contentType' => 'text/plain; charset=utf-8', 'body' => out.join("\n") }
          end

          def append_txt_record(out, rec)
            title, tags = rec.values_at('title', 'tags')
            out << "# #{rec['date']}  #{BULLET}  #{rec['mood'].upcase}"
            out << "## #{title}" unless title.to_s.empty?
            out.push('', rec['body'])
            out << "Tags: #{tags.join(', ')}" unless Array(tags).empty?
            out.push('', '-----', '')
          end
        end

        # Journal entry presentation and encrypted body handling.
        module EntryFormat
          module_function

          def to_iso(value)
            return Support.iso_now unless value

            parsed = value.is_a?(Time) ? value : Time.parse(value.to_s)
            parsed.utc.iso8601(3)
          rescue ArgumentError
            Support.iso_now
          end

          def to_json_array(raw)
            return raw if raw.is_a?(Array)
            return [] unless raw.is_a?(String)

            parsed = JSON.parse(raw)
            parsed.is_a?(Array) ? parsed : []
          rescue JSON::ParserError
            []
          end

          def preview_text(body)
            collapsed = body.to_s.gsub(/\s+/, ' ').strip
            collapsed.length <= 200 ? collapsed : "#{collapsed[0, 197]}#{ELLIPSIS}"
          end

          def decrypt_if_needed(row)
            if row['body_encrypted'] && Encryption.provider?
              begin
                return Encryption.decrypt(row['body_encrypted'], row['user_id'])
              rescue StandardError => e
                Logger.warn('Journal entry body could not be decrypted', { error: e })
              end
            end
            row['body'] || ''
          end

          def mood_level_for_entry(entry)
            return 'neutral' unless entry['mood_id']

            mood = Database.find_by_id(MOOD_TABLE, entry['mood_id'])
            mood ? MoodHelpers.level_by_score(mood['score']) : 'neutral'
          end

          def shape_entry(entry, body)
            {
              'id' => entry['id'], 'date' => to_iso(entry['written_at']), 'title' => entry['title'] || '',
              'preview' => preview_text(body), 'body' => body, 'mood' => mood_level_for_entry(entry),
              'tags' => to_json_array(entry['tags']), 'word_count' => entry['word_count'],
              'ai_summary' => entry['ai_summary'], 'ai_themes' => to_json_array(entry['ai_themes']),
              'prompt' => entry['prompt_id']
            }
          end
        end

        # Owner-scoped diary CRUD and streak service.
        module Service
          module_function

          def shape_entry(entry, body) = EntryFormat.shape_entry(entry, body)

          def list_entries_for_owner(user_id, limit = 100)
            rows = Database.find_many(TABLE, where: [{ field: 'user_id', operator: '=', value: user_id }],
                                             orderBy: [{ field: 'written_at', direction: 'desc' }], limit:)
            rows.map { |row| shape_entry(row, EntryFormat.decrypt_if_needed(row)) }
          end

          def get_entry_for_owner(user_id, id)
            row = Database.find_by_id(TABLE, id)
            return nil unless row && row['user_id'] == user_id

            shape_entry(row, EntryFormat.decrypt_if_needed(row))
          end

          def create_entry_for_owner(user_id, raw_input)
            input = Support.normalize_hash(raw_input)
            mood_id = input['mood'] ? MoodWrites.upsert_today_mood(user_id, input['mood']) : nil
            entry_id = insert_journal_row(user_id, input, mood_id)
            Database.update_by_id(MOOD_TABLE, mood_id, { journal_entry_id: entry_id }) if mood_id && entry_id
            return nil unless entry_id

            full = Database.find_by_id(TABLE, entry_id)
            full ? shape_entry(full, EntryFormat.decrypt_if_needed(full)) : nil
          end

          def update_entry_for_owner(user_id, id, raw_input)
            existing = Database.find_by_id(TABLE, id)
            return nil unless existing && existing['user_id'] == user_id

            patch = build_update_patch(user_id, id, existing, Support.normalize_hash(raw_input))
            Database.update_by_id(TABLE, id, patch)
            updated = Database.find_by_id(TABLE, id)
            updated ? shape_entry(updated, EntryFormat.decrypt_if_needed(updated)) : nil
          end

          def delete_entry_for_owner?(user_id, id)
            existing = Database.find_by_id(TABLE, id)
            return false unless existing && existing['user_id'] == user_id

            Database.delete_by_id(TABLE, id)[:affected].to_i.positive?
          end

          class << self
            alias delete_entry_for_owner delete_entry_for_owner?
          end

          def compute_streak(user_id) = Streak.compute_streak(user_id)

          def export_entries(user_id, max = 10_000)
            rows = Database.find_many(TABLE, where: [{ field: 'user_id', operator: '=', value: user_id }],
                                             orderBy: [{ field: 'written_at', direction: 'desc' }], limit: max)
            rows.map { |entry| to_export_record(entry) }
          end

          def insert_journal_row(user_id, input, mood_id)
            body = input['body'].to_s
            fields = journal_fields(input, body)
            fields.merge!(user_id:, body_encrypted: Encryption.provider? ? Encryption.encrypt(body, user_id) : nil,
                          mood_id:, is_private: true, created_at: Support.iso_now)
            res = Database.create(TABLE, fields)
            res[:data]&.[]('id')
          end

          def journal_fields(input, body)
            { title: input['title'], body:, body_iv: nil, prompt_id: input['prompt_id'], activity_ids: '[]',
              tags: JSON.generate(input['tags'] || []), word_count: word_count(body), ai_summary: nil, ai_themes: nil,
              written_at: EntryFormat.to_iso(input['written_at']) }
          end

          def build_update_patch(user_id, id, existing, input)
            patch = { 'updated_at' => Support.iso_now }
            patch['title'] = input['title'] if input.key?('title')
            apply_body_patch(patch, user_id, input['body']) if input.key?('body')
            patch['tags'] = JSON.generate(input['tags']) if input.key?('tags')
            MoodWrites.apply_mood_patch(patch, user_id, id, existing, input['mood']) if input['mood']
            patch
          end

          def apply_body_patch(patch, user_id, body)
            patch['body'] = body
            patch['word_count'] = word_count(body)
            patch['body_encrypted'] = Encryption.encrypt(body, user_id) if Encryption.provider?
          end

          def to_export_record(entry)
            {
              'id' => entry['id'], 'date' => EntryFormat.to_iso(entry['written_at']), 'title' => entry['title'] || '',
              'mood' => EntryFormat.mood_level_for_entry(entry), 'tags' => EntryFormat.to_json_array(entry['tags']),
              'word_count' => entry['word_count'], 'body' => EntryFormat.decrypt_if_needed(entry)
            }
          end

          def utc_day_start(time) = Time.utc(time.year, time.month, time.day)
          def word_count(text) = text.to_s.split(/\s+/).reject(&:empty?).length
        end

        # Consecutive journal days based on the owner's written timestamps.
        module Streak
          module_function

          def compute_streak(user_id)
            today = Service.utc_day_start(Time.now.utc)
            days = streak_days_set(user_id, today)
            count_consecutive_days(days, today)
          end

          def streak_days_set(user_id, today)
            rows = Database.find_many(TABLE, select: ['written_at'], where: [
                                        { field: 'user_id', operator: '=', value: user_id },
                                        { field: 'written_at', operator: '>=',
                                          value: (today - (364 * DAY_SECONDS)).iso8601(3) },
                                        { field: 'written_at', operator: '<', value: (today + DAY_SECONDS).iso8601(3) }
                                      ])
            rows.to_set { |row| EntryFormat.to_iso(row['written_at'])[0, 10] }
          end

          def count_consecutive_days(days, today)
            streak = 0
            365.times do |i|
              day = (today - (i * DAY_SECONDS)).iso8601[0, 10]
              if days.include?(day)
                streak += 1
              elsif i.positive?
                break
              end
            end
            streak
          end
        end

        # Mood entries associated with journal writes.
        module MoodWrites
          module_function

          def upsert_today_mood(user_id, mood)
            score = SCORE_BY_LEVEL.fetch(mood)
            now = Time.now.utc
            today = Service.utc_day_start(now)
            existing = find_today_mood(user_id, today)
            return update_existing_mood(existing['id'], score, mood) if existing

            res = Database.create(MOOD_TABLE, { user_id:, score:, label: mood, activities: '[]',
                                                recorded_at: now.iso8601(3), created_at: now.iso8601(3) })
            res[:data]&.[]('id')
          end

          def find_today_mood(user_id, today)
            Database.find_many(MOOD_TABLE, select: ['id'], where: [
                                 { field: 'user_id', operator: '=', value: user_id },
                                 { field: 'recorded_at', operator: '>=', value: today.iso8601(3) },
                                 { field: 'recorded_at', operator: '<', value: (today + DAY_SECONDS).iso8601(3) }
                               ], orderBy: [{ field: 'recorded_at', direction: 'desc' }], limit: 1).first
          end

          def update_existing_mood(mood_id, score, mood)
            Database.update_by_id(MOOD_TABLE, mood_id, { score:, label: mood })
            mood_id
          end

          def apply_mood_patch(patch, user_id, id, existing, mood)
            score = SCORE_BY_LEVEL.fetch(mood)
            if existing['mood_id']
              Database.update_by_id(MOOD_TABLE, existing['mood_id'], { score:, label: mood })
            else
              now = Support.iso_now
              res = Database.create(MOOD_TABLE, { user_id:, score:, label: mood, activities: '[]',
                                                  recorded_at: now, created_at: now, journal_entry_id: id })
              patch['mood_id'] = res[:data]&.[]('id')
            end
          end
        end
      end
    end
  end
end
