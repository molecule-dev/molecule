# frozen_string_literal: true

require_relative 'xml_helpers'

module Molecule
  module Utilities
    module ExportPptx
      # OOXML DrawingML chart XML generator (bar, line, pie).
      module ChartXml
        CHART_NS = 'http://schemas.openxmlformats.org/drawingml/2006/chart'
        DML_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'

        module_function

        def build(element)
          kind = XmlHelpers.fetch(element, :chart).to_s
          series = XmlHelpers.fetch(element, :series) || []
          title = XmlHelpers.fetch(element, :title)
          show_legend = resolve_legend(element, series)
          %(#{XmlHelpers::XML_DECL}<c:chartSpace xmlns:c="#{CHART_NS}" xmlns:a="#{DML_NS}">) \
            "<c:chart>#{title_xml(title)}<c:plotArea><c:layout/>#{plot_xml(kind, series)}</c:plotArea>" \
            "#{'<c:legend><c:legendPos val="r"/></c:legend>' if show_legend}</c:chart></c:chartSpace>"
        end

        def resolve_legend(element, series)
          explicit = XmlHelpers.fetch(element, :showLegend)
          explicit.nil? ? series.length > 1 : explicit
        end

        def title_xml(title)
          return '' unless title.is_a?(String) && !title.empty?

          '<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r>' \
            "<a:t>#{XmlHelpers.escape_xml(title)}</a:t></a:r></a:p></c:rich></c:tx></c:title>"
        end

        def plot_xml(kind, series)
          case kind
          when 'bar' then bar_plot_xml(series)
          when 'line' then line_plot_xml(series)
          when 'pie' then pie_plot_xml(series.first(1))
          else raise ArgumentError, "Unknown chart kind: #{kind}"
          end
        end

        def bar_plot_xml(series)
          '<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>' \
            "#{series_list_xml(series)}" \
            "<c:axId val=\"1\"/><c:axId val=\"2\"/></c:barChart>#{axes_xml}"
        end

        def line_plot_xml(series)
          '<c:lineChart><c:grouping val="standard"/>' \
            "#{series_list_xml(series)}" \
            "<c:axId val=\"1\"/><c:axId val=\"2\"/></c:lineChart>#{axes_xml}"
        end

        def pie_plot_xml(series)
          "<c:pieChart>#{series_list_xml(series)}</c:pieChart>"
        end

        def axes_xml
          '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling>' \
            '<c:delete val="0"/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx>' \
            '<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling>' \
            '<c:delete val="0"/><c:axPos val="l"/><c:crossAx val="1"/></c:valAx>'
        end

        def series_list_xml(series)
          series.each_with_index.map { |ser, idx| series_xml(ser, idx) }.join
        end

        def series_xml(ser, idx)
          name = XmlHelpers.escape_xml(XmlHelpers.fetch(ser, :name).to_s)
          points = XmlHelpers.fetch(ser, :data) || []
          %(<c:ser><c:idx val="#{idx}"/><c:order val="#{idx}"/><c:tx><c:v>#{name}</c:v></c:tx>) \
            "#{categories_xml(points)}#{values_xml(points)}</c:ser>"
        end

        def categories_xml(points)
          pts = points.each_with_index.map do |pt, idx|
            %(<c:pt idx="#{idx}"><c:v>#{XmlHelpers.escape_xml(XmlHelpers.fetch(pt, :label))}</c:v></c:pt>)
          end.join
          %(<c:cat><c:strLit><c:ptCount val="#{points.length}"/>#{pts}</c:strLit></c:cat>)
        end

        def values_xml(points)
          pts = points.each_with_index.map do |pt, idx|
            %(<c:pt idx="#{idx}"><c:v>#{XmlHelpers.fetch(pt, :value)}</c:v></c:pt>)
          end.join
          %(<c:val><c:numLit><c:ptCount val="#{points.length}"/>#{pts}</c:numLit></c:val>)
        end
      end
    end
  end
end
