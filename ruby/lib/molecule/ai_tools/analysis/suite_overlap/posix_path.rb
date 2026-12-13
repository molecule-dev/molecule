# frozen_string_literal: true

module Molecule
  module Core
    module AiTools
      module Analysis
        module SuiteOverlap
          # Pure POSIX path helpers matching Node's path.posix normalize, join, and resolve.
          module PosixPath
            module_function

            def normalize(path)
              return '.' if path.empty?

              absolute = path.start_with?('/')
              trailing = path.end_with?('/')
              normalized = collapse_segments(path.split('/'), absolute)
              format_normalized(normalized, absolute, trailing)
            end

            def collapse_segments(segments, absolute)
              out = []
              segments.each do |seg|
                next if seg.empty? || seg == '.'

                apply_segment(out, seg, absolute)
              end
              out
            end

            def apply_segment(out, seg, absolute)
              if seg == '..'
                if !out.empty? && out.last != '..'
                  out.pop
                elsif !absolute
                  out << '..'
                end
              else
                out << seg
              end
            end

            def format_normalized(segments, absolute, trailing)
              joined = segments.join('/')
              if joined.empty?
                return '/' if absolute

                return trailing ? './' : '.'
              end

              result = absolute ? "/#{joined}" : joined
              trailing && !result.end_with?('/') ? "#{result}/" : result
            end

            def join(*parts)
              non_empty = parts.reject(&:empty?)
              return '.' if non_empty.empty?

              normalize(non_empty.join('/'))
            end

            def resolve(*parts)
              resolved = ''
              parts.reverse_each do |part|
                next if part.nil? || part.empty?

                resolved = resolved.empty? ? part : "#{part}/#{resolved}"
                break if resolved.start_with?('/')
              end
              strip_trailing_slash(normalize(resolved.start_with?('/') ? resolved : "/#{resolved}"))
            end

            def strip_trailing_slash(path)
              path.length > 1 && path.end_with?('/') ? path[0...-1] : path
            end
          end
        end
      end
    end
  end
end
