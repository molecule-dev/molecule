# frozen_string_literal: true

module Molecule
  module Providers
    module Search
      # Translate pagination, filters, facets and safe snippets to the portable schema.
      module TypesenseResults
        private

        def paginate(index, params, page, size)
          return find(index, params.merge(page:, per_page: size)) if size <= 250

          offset = (page - 1) * size
          result = find(index, params.merge(offset:, limit: 250))
          more(index, params, offset, size, result)
          result
        end

        def more(index, params, offset, size, result)
          rows = result.fetch('hits')
          250.step(size - 1, 250) do |start|
            break if offset + start >= result['found'] || rows.length != start

            rows.concat(find(index, params.merge(offset: offset + start, limit: [250, size - start].min))['hits'])
          end
        end

        def text(value) = value.strip.empty? ? '*' : value

        def parameters(query, marker)
          params = { q: text(query[:text]), query_by: '*' }
          params[:filter_by] = filter_string(query) if query[:filters]
          params[:sort_by] = sort(query).join(',') if query[:sort]
          params[:facet_by] = query[:facets].join(',') if query[:facets]
          return params unless marker

          params.merge(highlight_full_fields: '*', highlight_start_tag: "#{marker}[", highlight_end_tag: "#{marker}]")
        end

        def filter_string(query)
          filters(query, 'Typesense') do |key, value|
            raise 'Typesense string filters cannot contain backticks' if value.to_s.include?('`')

            "#{key}:=#{value.is_a?(String) ? "`#{value}`" : value}"
          end.join(' && ')
        end

        def facets(entries)
          return if Array(entries).empty?

          entries.to_h { |row| [row['field_name'], row['counts'].map { |item| item.slice('value', 'count') }] }
        end

        def format_hit(hit, marker)
          doc = hit.fetch('document')
          result = { id: doc['id'].to_s, score: score(hit), document: doc.except('id') }
          return result unless marker

          add_highlights(hit, marker, result)
        end

        def add_highlights(hit, marker, result)
          fields = Array(hit['highlights']).select { |row| row['snippet'].is_a?(String) }
          unless fields.empty?
            result[:highlights] = fields.to_h do |row|
              [row['field'], [highlight(row['snippet'], marker)]]
            end
          end
          result
        end
      end
    end
  end
end
