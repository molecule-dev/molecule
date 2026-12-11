use std::fmt::Write;

use crate::{
    Alignment, ChartKind, Error, Placement, Series, ShapeKind, TextStyle, VerticalAlignment, color,
    escape, package::R, spreadsheet::column,
};

const DRAWING: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
const CHART: &str = "http://schemas.openxmlformats.org/drawingml/2006/chart";

pub(crate) fn transform(placement: Placement) -> Result<String, Error> {
    let [x, y, w, h] = placement.units()?;
    Ok(format!(
        r#"<a:off x="{x}" y="{y}"/><a:ext cx="{w}" cy="{h}"/>"#
    ))
}

fn properties(geometry: &str, transform: &str, adjustment: &str, fill: &str, line: &str) -> String {
    format!(
        r#"<p:spPr><a:xfrm>{transform}</a:xfrm><a:prstGeom prst="{geometry}"><a:avLst>{adjustment}</a:avLst></a:prstGeom>{fill}{line}</p:spPr>"#
    )
}

pub(crate) fn text(
    id: usize,
    placement: Placement,
    body: &str,
    style: &TextStyle,
) -> Result<String, Error> {
    let transform = transform(placement)?;
    let font = style.font_size.unwrap_or(18.0);
    if !font.is_finite() || !(1.0..=400.0).contains(&font) || body.len() > 1024 * 1024 {
        return Err(Error::InvalidElement);
    }
    let colour = style
        .color
        .as_deref()
        .map(color)
        .transpose()?
        .unwrap_or_else(|| "000000".into());
    let size = (font * 100.0).round() as u32;
    let bold = usize::from(style.bold.unwrap_or_default());
    let italic = usize::from(style.italic.unwrap_or_default());
    let underline = if style.underline.unwrap_or_default() {
        "sng"
    } else {
        "none"
    };
    let face = style
        .font_face
        .as_deref()
        .map(|face| format!(r#"<a:latin typeface="{}"/>"#, escape(face)))
        .unwrap_or_default();
    let align = match style.align.unwrap_or_default() {
        Alignment::Left => "l",
        Alignment::Center => "ctr",
        Alignment::Right => "r",
        Alignment::Justify => "just",
    };
    let vertical = match style.valign.unwrap_or_default() {
        VerticalAlignment::Top => "t",
        VerticalAlignment::Middle => "ctr",
        VerticalAlignment::Bottom => "b",
    };
    let paragraphs=body.split('\n').map(|line|format!(
        r#"<a:p><a:pPr algn="{align}"/><a:r><a:rPr sz="{size}" b="{bold}" i="{italic}" u="{underline}"><a:solidFill><a:srgbClr val="{colour}"/></a:solidFill>{face}</a:rPr><a:t xml:space="preserve">{}</a:t></a:r></a:p>"#,
        escape(line)
    )).collect::<String>();
    let properties = properties(
        "rect",
        &transform,
        "",
        "<a:noFill/>",
        "<a:ln><a:noFill/></a:ln>",
    );
    Ok(format!(
        r#"<p:sp><p:nvSpPr><p:cNvPr id="{id}" name="Text {id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>{properties}<p:txBody><a:bodyPr anchor="{vertical}" wrap="square"/><a:lstStyle/>{paragraphs}</p:txBody></p:sp>"#
    ))
}

pub(crate) fn shape(
    id: usize,
    placement: Placement,
    shape: ShapeKind,
    fill: Option<&str>,
    line: Option<&str>,
    line_width: Option<f64>,
    rect_radius: Option<f64>,
) -> Result<String, Error> {
    let transform = transform(placement)?;
    let kind = match shape {
        ShapeKind::Rect => "rect",
        ShapeKind::RoundedRect => "roundRect",
        ShapeKind::Ellipse => "ellipse",
        ShapeKind::Line => "line",
    };
    let fill = paint(fill)?;
    let outline = paint(line.or(line_width.map(|_| "000000")))?;
    let width = line_width.unwrap_or(1.0);
    if !width.is_finite() || !(0.0..=400.0).contains(&width) {
        return Err(Error::InvalidElement);
    }
    let outline = format!(
        r#"<a:ln w="{}">{outline}</a:ln>"#,
        (width * 12_700.0).round() as u32
    );
    let adjustment = if let Some(radius) = rect_radius {
        if !radius.is_finite() || !(0.0..=1.0).contains(&radius) {
            return Err(Error::InvalidElement);
        }
        if matches!(shape, ShapeKind::RoundedRect) {
            format!(
                r#"<a:gd name="adj" fmla="val {}"/>"#,
                (radius * 50_000.0).round() as u32
            )
        } else {
            String::new()
        }
    } else {
        String::new()
    };
    let properties = properties(kind, &transform, &adjustment, &fill, &outline);
    Ok(format!(
        r#"<p:sp><p:nvSpPr><p:cNvPr id="{id}" name="Shape {id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>{properties}</p:sp>"#
    ))
}

pub(crate) fn image(
    id: usize,
    relation: usize,
    placement: Placement,
    alt: Option<&str>,
) -> Result<String, Error> {
    let transform = transform(placement)?;
    let description = escape(alt.unwrap_or_default());
    Ok(format!(
        r#"<p:pic><p:nvPicPr><p:cNvPr id="{id}" name="Image {id}" descr="{description}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId{relation}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm>{transform}</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>"#
    ))
}

pub(crate) fn graphic(id: usize, relation: usize, placement: Placement) -> Result<String, Error> {
    let transform = transform(placement)?;
    Ok(format!(
        r#"<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="{id}" name="Chart {id}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm>{transform}</p:xfrm><a:graphic><a:graphicData uri="{CHART}"><c:chart xmlns:c="{CHART}" r:id="rId{relation}"/></a:graphicData></a:graphic></p:graphicFrame>"#
    ))
}

pub(crate) fn chart(
    kind: ChartKind,
    series: &[Series],
    title: Option<&str>,
    legend: Option<bool>,
) -> Result<String, Error> {
    if series.is_empty()
        || series.len() > 128
        || series.iter().any(|series| {
            series.data.is_empty()
                || series.data.len() > 1000
                || series.data.iter().any(|point| !point.value.is_finite())
        })
    {
        return Err(Error::InvalidElement);
    }
    let (element, options) = match kind {
        ChartKind::Bar => (
            "barChart",
            r#"<c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>"#,
        ),
        ChartKind::Line => (
            "lineChart",
            r#"<c:grouping val="standard"/><c:varyColors val="0"/>"#,
        ),
        ChartKind::Pie => ("pieChart", r#"<c:varyColors val="1"/>"#),
    };
    let mut series_xml = String::new();
    for (index, job) in kind.displayed_series(series).iter().enumerate() {
        let mut labels = String::new();
        let mut numbers = String::new();
        for (index, point) in job.data.iter().enumerate() {
            write!(
                labels,
                r#"<c:pt idx="{index}"><c:v>{}</c:v></c:pt>"#,
                escape(&point.label)
            )
            .unwrap();
            write!(
                numbers,
                r#"<c:pt idx="{index}"><c:v>{}</c:v></c:pt>"#,
                point.value
            )
            .unwrap();
        }
        let count = job.data.len();
        let last = count + 1;
        let column = column(index + 1);
        write!(series_xml,r#"<c:ser><c:idx val="{index}"/><c:order val="{index}"/><c:tx><c:strRef><c:f>Sheet1!${column}$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>{}</c:v></c:pt></c:strCache></c:strRef></c:tx><c:cat><c:strRef><c:f>Sheet1!$A$2:$A${last}</c:f><c:strCache><c:ptCount val="{count}"/>{labels}</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:f>Sheet1!${column}$2:${column}${last}</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="{count}"/>{numbers}</c:numCache></c:numRef></c:val></c:ser>"#,escape(&job.name)).unwrap();
    }
    let (axis_ids, axes) = if matches!(kind, ChartKind::Pie) {
        ("", "")
    } else {
        (
            r#"<c:axId val="100"/><c:axId val="101"/>"#,
            r#"<c:catAx><c:axId val="100"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/><c:crossAx val="101"/><c:crosses val="autoZero"/><c:auto val="1"/></c:catAx><c:valAx><c:axId val="101"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:tickLblPos val="nextTo"/><c:crossAx val="100"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>"#,
        )
    };
    let title=title.map(|title|format!(r#"<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>{}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>"#,escape(title))).unwrap_or_default();
    let legend = if legend.unwrap_or(series.len() > 1) {
        r#"<c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend>"#
    } else {
        ""
    };
    Ok(format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><c:chartSpace xmlns:c="{CHART}" xmlns:a="{DRAWING}" xmlns:r="{R}"><c:chart>{title}<c:plotArea><c:layout/><c:{element}>{options}{series_xml}{axis_ids}</c:{element}>{axes}</c:plotArea>{legend}<c:plotVisOnly val="1"/></c:chart><c:externalData r:id="rId1"><c:autoUpdate val="0"/></c:externalData></c:chartSpace>"#
    ))
}

pub(crate) fn paint(fill: Option<&str>) -> Result<String, Error> {
    fill.map_or_else(
        || Ok("<a:noFill/>".into()),
        |fill| {
            let fill = color(fill)?;
            Ok(format!(
                r#"<a:solidFill><a:srgbClr val="{fill}"/></a:solidFill>"#
            ))
        },
    )
}
