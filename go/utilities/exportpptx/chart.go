package exportpptx

import (
	"archive/zip"
	"bytes"
	"fmt"
	"math"
	"strconv"
	"strings"
)

func chartXML(element Element) (string, []byte, error) {
	if len(element.Series) == 0 || len(element.Series) > 32 || len(element.Title) > 4096 || !validText(element.Title) {
		return "", nil, ErrDeck
	}
	series := element.Series
	var settings string
	switch element.Chart {
	case "bar":
		settings = `<c:barDir val="col"/><c:grouping val="clustered"/>`
	case "line":
		settings = `<c:grouping val="standard"/>`
	case "pie":
		settings = `<c:varyColors val="1"/>`
		series = series[:1]
	default:
		return "", nil, ErrDeck
	}
	var chart strings.Builder
	chart.WriteString(`<c:chartSpace xmlns:c="` + chartNamespace + `" xmlns:a="` + drawingNamespace + `" xmlns:r="` + officeRelationships + `"><c:chart>`)
	if element.Title != "" {
		chart.WriteString(`<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>` + escape(element.Title) + `</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`)
	} else {
		chart.WriteString(`<c:autoTitleDeleted val="1"/>`)
	}
	fmt.Fprintf(&chart, `<c:plotArea><c:layout/><c:%sChart>%s`, element.Chart, settings)
	worksheet := make(map[int][]string)
	for index, entry := range series {
		if err := writeChartSeries(&chart, worksheet, index, entry); err != nil {
			return "", nil, err
		}
	}
	if element.Chart == "bar" {
		chart.WriteString(`<c:gapWidth val="150"/><c:overlap val="0"/>`)
	}
	if element.Chart != "pie" {
		chart.WriteString(`<c:axId val="100"/><c:axId val="200"/>`)
	}
	fmt.Fprintf(&chart, `</c:%sChart>`, element.Chart)
	if element.Chart != "pie" {
		chart.WriteString(categoryAxis + valueAxis)
	}
	chart.WriteString(`</c:plotArea>`)
	if (element.ShowLegend == nil && len(element.Series) > 1) || (element.ShowLegend != nil && *element.ShowLegend) {
		chart.WriteString(`<c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend>`)
	}
	chart.WriteString(`<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart><c:externalData r:id="rId1"><c:autoUpdate val="0"/></c:externalData></c:chartSpace>`)
	workbook, err := chartWorkbook(worksheet)
	return chart.String(), workbook, err
}

const categoryAxis = `<c:catAx><c:axId val="100"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="b"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="200"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/></c:catAx>`
const valueAxis = `<c:valAx><c:axId val="200"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="l"/><c:majorGridlines/><c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="100"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`

func writeChartSeries(chart *strings.Builder, worksheet map[int][]string, index int, entry Series) error {
	if len(entry.Data) == 0 || len(entry.Data) > 1024 || len(entry.Name) > 512 || !validText(entry.Name) {
		return ErrDeck
	}
	categoryColumn, valueColumn := spreadsheetColumn(index*2), spreadsheetColumn(index*2+1)
	name := escape(entry.Name)
	worksheet[1] = append(worksheet[1], `<c r="`+valueColumn+`1" t="inlineStr"><is><t>`+name+`</t></is></c>`)
	fmt.Fprintf(chart, `<c:ser><c:idx val="%d"/><c:order val="%d"/><c:tx><c:strRef><c:f>Sheet1!$%s$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>%s</c:v></c:pt></c:strCache></c:strRef></c:tx>`, index, index, valueColumn, name)
	var labels, values strings.Builder
	for pointIndex, point := range entry.Data {
		if len(point.Label) > 512 || !validText(point.Label) || math.IsInf(point.Value, 0) || math.IsNaN(point.Value) {
			return ErrDeck
		}
		label, value := escape(point.Label), strconv.FormatFloat(point.Value, 'g', -1, 64)
		fmt.Fprintf(&labels, `<c:pt idx="%d"><c:v>%s</c:v></c:pt>`, pointIndex, label)
		fmt.Fprintf(&values, `<c:pt idx="%d"><c:v>%s</c:v></c:pt>`, pointIndex, value)
		row := pointIndex + 2
		worksheet[row] = append(worksheet[row], fmt.Sprintf(`<c r="%s%d" t="inlineStr"><is><t>%s</t></is></c><c r="%s%d"><v>%s</v></c>`, categoryColumn, row, label, valueColumn, row, value))
	}
	count, end := len(entry.Data), len(entry.Data)+1
	fmt.Fprintf(chart, `<c:cat><c:strRef><c:f>Sheet1!$%s$2:$%s$%d</c:f><c:strCache><c:ptCount val="%d"/>%s</c:strCache></c:strRef></c:cat>`, categoryColumn, categoryColumn, end, count, labels.String())
	fmt.Fprintf(chart, `<c:val><c:numRef><c:f>Sheet1!$%s$2:$%s$%d</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="%d"/>%s</c:numCache></c:numRef></c:val></c:ser>`, valueColumn, valueColumn, end, count, values.String())
	return nil
}

func spreadsheetColumn(index int) string {
	last := string(rune('A' + index%26))
	if index < 26 {
		return last
	}
	return string(rune('A'+index/26-1)) + last
}

func chartWorkbook(rows map[int][]string) ([]byte, error) {
	const spreadsheet = `http://schemas.openxmlformats.org/spreadsheetml/2006/main`
	var worksheet strings.Builder
	worksheet.WriteString(`<worksheet xmlns="` + spreadsheet + `"><sheetData>`)
	for index := 1; index <= len(rows); index++ {
		fmt.Fprintf(&worksheet, `<row r="%d">%s</row>`, index, strings.Join(rows[index], ""))
	}
	worksheet.WriteString(`</sheetData></worksheet>`)
	var buffer bytes.Buffer
	archive := zip.NewWriter(&buffer)
	files := []struct{ name, content string }{
		{"[Content_Types].xml", `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`},
		{"_rels/.rels", relXML([]relationship{related("rId1", "officeDocument", "xl/workbook.xml")})},
		{"xl/workbook.xml", `<workbook xmlns="` + spreadsheet + `" xmlns:r="` + officeRelationships + `"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`},
		{"xl/_rels/workbook.xml.rels", relXML([]relationship{related("rId1", "worksheet", "worksheets/sheet1.xml")})},
		{"xl/worksheets/sheet1.xml", worksheet.String()},
	}
	for _, file := range files {
		entry, err := archive.Create(file.name)
		if err != nil {
			return nil, err
		}
		if _, err := fmt.Fprint(entry, xmlHeader, file.content); err != nil {
			return nil, err
		}
	}
	if err := archive.Close(); err != nil {
		return nil, err
	}
	return buffer.Bytes(), nil
}
