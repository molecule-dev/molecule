use std::{
    collections::BTreeSet,
    fmt::Write as _,
    io::{Cursor, Write as _},
};

use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

use crate::{
    Deck, Element, Error, ImageResolver, Layout, MAX_ASSETS, Placement, Slide, TextStyle, asset,
    drawing, escape, spreadsheet,
};

const P: &str = "http://schemas.openxmlformats.org/presentationml/2006/main";
const A: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
pub(crate) const R: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
pub(crate) const XML: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#;
const GROUP: &str = r#"<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>"#;
const COLOR_MAP: &str = r#"<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>"#;
const COLOR_OVERRIDE: &str = r#"<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>"#;

pub(crate) struct PowerPoint {
    zip: ZipWriter<Cursor<Vec<u8>>>,
    overrides: Vec<(String, &'static str)>,
    slide_count: usize,
    image_count: usize,
    chart_count: usize,
    total_assets: usize,
    total_bytes: usize,
    media: BTreeSet<&'static str>,
    layout: Layout,
}

impl PowerPoint {
    pub(crate) fn new(deck: &Deck) -> Result<Self, Error> {
        let mut writer = Self {
            zip: ZipWriter::new(Cursor::new(Vec::new())),
            overrides: Vec::new(),
            slide_count: 0,
            image_count: 0,
            chart_count: 0,
            total_assets: 0,
            total_bytes: 0,
            media: BTreeSet::new(),
            layout: deck
                .slides
                .iter()
                .find_map(|slide| slide.layout)
                .unwrap_or_default(),
        };
        writer.text("_rels/.rels",&relationships(&[
            relationship(1,"officeDocument","ppt/presentation.xml"),
            r#"<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>"#.into(),
            relationship(3,"extended-properties","docProps/app.xml"),
        ]))?;
        let title = escape(deck.title.as_deref().unwrap_or_default());
        let author = escape(deck.author.as_deref().unwrap_or_default());
        let subject = escape(deck.subject.as_deref().unwrap_or_default());
        let company = escape(deck.company.as_deref().unwrap_or_default());
        writer.xml("docProps/core.xml","application/vnd.openxmlformats-package.core-properties+xml",&format!(
            r#"{XML}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>{title}</dc:title><dc:subject>{subject}</dc:subject><dc:creator>{author}</dc:creator></cp:coreProperties>"#
        ))?;
        writer.xml("docProps/app.xml","application/vnd.openxmlformats-officedocument.extended-properties+xml",&format!(
            r#"{XML}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Molecule</Application><Company>{company}</Company></Properties>"#
        ))?;
        writer.xml(
            "ppt/theme/theme1.xml",
            "application/vnd.openxmlformats-officedocument.theme+xml",
            &theme(),
        )?;
        writer.xml("ppt/slideMasters/slideMaster1.xml","application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml",&format!(
            r#"{XML}<p:sldMaster xmlns:a="{A}" xmlns:r="{R}" xmlns:p="{P}"><p:cSld name="Molecule"><p:spTree>{GROUP}</p:spTree></p:cSld>{COLOR_MAP}<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>"#
        ))?;
        writer.text(
            "ppt/slideMasters/_rels/slideMaster1.xml.rels",
            &relationships(&[
                relationship(1, "slideLayout", "../slideLayouts/slideLayout1.xml"),
                relationship(2, "theme", "../theme/theme1.xml"),
            ]),
        )?;
        writer.xml("ppt/slideLayouts/slideLayout1.xml","application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml",&format!(
            r#"{XML}<p:sldLayout xmlns:a="{A}" xmlns:r="{R}" xmlns:p="{P}" type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>{GROUP}</p:spTree></p:cSld>{COLOR_OVERRIDE}</p:sldLayout>"#
        ))?;
        writer.text(
            "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
            &relationships(&[relationship(
                1,
                "slideMaster",
                "../slideMasters/slideMaster1.xml",
            )]),
        )?;
        writer.xml("ppt/notesMasters/notesMaster1.xml","application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml",&format!(
            r#"{XML}<p:notesMaster xmlns:a="{A}" xmlns:r="{R}" xmlns:p="{P}"><p:cSld><p:spTree>{GROUP}</p:spTree></p:cSld>{COLOR_MAP}<p:notesStyle/></p:notesMaster>"#
        ))?;
        writer.text(
            "ppt/notesMasters/_rels/notesMaster1.xml.rels",
            &relationships(&[relationship(1, "theme", "../theme/theme1.xml")]),
        )?;
        Ok(writer)
    }

    pub(crate) async fn slide(
        &mut self,
        slide: &Slide,
        resolver: Option<&dyn ImageResolver>,
    ) -> Result<(), Error> {
        self.slide_count += 1;
        let page = self.slide_count;
        let mut relations = vec![relationship(
            1,
            "slideLayout",
            "../slideLayouts/slideLayout1.xml",
        )];
        let mut shapes = String::from(GROUP);
        if let Some(notes) = &slide.notes {
            let path = format!("../notesSlides/notesSlide{page}.xml");
            relations.push(relationship(2, "notesSlide", &path));
            self.notes(page, notes)?;
        }
        for (index, element) in slide.elements.iter().enumerate() {
            let id = index + 2;
            let relation = relations.len() + 1;
            let xml = match element {
                Element::Text {
                    placement,
                    body,
                    style,
                } => drawing::text(id, *placement, body, style)?,
                Element::Shape {
                    placement,
                    shape,
                    fill,
                    line,
                    line_width,
                    rect_radius,
                } => drawing::shape(
                    id,
                    *placement,
                    *shape,
                    fill.as_deref(),
                    line.as_deref(),
                    *line_width,
                    *rect_radius,
                )?,
                Element::Image { placement, image } => {
                    let (data, extension) = asset(image, resolver).await?;
                    self.total_assets = self.total_assets.saturating_add(data.len());
                    if self.total_assets > MAX_ASSETS {
                        return Err(Error::SizeLimit);
                    }
                    self.image_count += 1;
                    self.media.insert(extension);
                    let name = format!("image{}.{}", self.image_count, extension);
                    self.binary(&format!("ppt/media/{name}"), &data)?;
                    relations.push(relationship(relation, "image", &format!("../media/{name}")));
                    drawing::image(id, relation, *placement, image.alt_text.as_deref())?
                }
                Element::Chart {
                    placement,
                    chart,
                    title,
                    series,
                    show_legend,
                } => {
                    self.chart_count += 1;
                    let name = format!("chart{}.xml", self.chart_count);
                    let chart_xml = drawing::chart(*chart, series, title.as_deref(), *show_legend)?;
                    self.xml(
                        &format!("ppt/charts/{name}"),
                        "application/vnd.openxmlformats-officedocument.drawingml.chart+xml",
                        &chart_xml,
                    )?;
                    let workbook_name =
                        format!("Microsoft_Excel_Worksheet{}.xlsx", self.chart_count);
                    let workbook = spreadsheet::workbook(chart.displayed_series(series))?;
                    self.binary(&format!("ppt/embeddings/{workbook_name}"), &workbook)?;
                    self.text(
                        &format!("ppt/charts/_rels/{name}.rels"),
                        &relationships(&[relationship(
                            1,
                            "package",
                            &format!("../embeddings/{workbook_name}"),
                        )]),
                    )?;
                    relations.push(relationship(
                        relation,
                        "chart",
                        &format!("../charts/{name}"),
                    ));
                    drawing::graphic(id, relation, *placement)?
                }
            };
            shapes.push_str(&xml);
        }
        let background = slide
            .background
            .as_deref()
            .map(|background| -> Result<String, Error> {
                let paint = drawing::paint(Some(background))?;
                Ok(format!(
                    "<p:bg><p:bgPr>{paint}<a:effectLst/></p:bgPr></p:bg>"
                ))
            })
            .transpose()?
            .unwrap_or_default();
        self.xml(&format!("ppt/slides/slide{page}.xml"),"application/vnd.openxmlformats-officedocument.presentationml.slide+xml",&format!(
            r#"{XML}<p:sld xmlns:a="{A}" xmlns:r="{R}" xmlns:p="{P}"><p:cSld>{background}<p:spTree>{shapes}</p:spTree></p:cSld>{COLOR_OVERRIDE}</p:sld>"#
        ))?;
        self.text(
            &format!("ppt/slides/_rels/slide{page}.xml.rels"),
            &relationships(&relations),
        )
    }

    fn notes(&mut self, page: usize, notes: &str) -> Result<(), Error> {
        let text = drawing::text(
            2,
            Placement {
                x: 0.5,
                y: 0.5,
                w: 7.5,
                h: 5.0,
            },
            notes,
            &TextStyle::default(),
        )?
        .replace(
            "<p:nvPr/>",
            r#"<p:nvPr><p:ph type="body" idx="1"/></p:nvPr>"#,
        );
        self.xml(&format!("ppt/notesSlides/notesSlide{page}.xml"),"application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml",&format!(
            r#"{XML}<p:notes xmlns:a="{A}" xmlns:r="{R}" xmlns:p="{P}"><p:cSld><p:spTree>{GROUP}{text}</p:spTree></p:cSld>{COLOR_OVERRIDE}</p:notes>"#
        ))?;
        self.text(
            &format!("ppt/notesSlides/_rels/notesSlide{page}.xml.rels"),
            &relationships(&[
                relationship(1, "notesMaster", "../notesMasters/notesMaster1.xml"),
                relationship(2, "slide", &format!("../slides/slide{page}.xml")),
            ]),
        )
    }

    pub(crate) fn finish(mut self) -> Result<Vec<u8>, Error> {
        let (width, height) = self.layout.dimensions();
        let mut relations = vec![
            relationship(1, "slideMaster", "slideMasters/slideMaster1.xml"),
            relationship(2, "notesMaster", "notesMasters/notesMaster1.xml"),
        ];
        let mut slides = String::new();
        for index in 1..=self.slide_count {
            let relation = index + 2;
            let slide_id = index + 255;
            relations.push(relationship(
                relation,
                "slide",
                &format!("slides/slide{index}.xml"),
            ));
            write!(slides, r#"<p:sldId id="{slide_id}" r:id="rId{relation}"/>"#).unwrap();
        }
        self.xml("ppt/presentation.xml","application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",&format!(
            r#"{XML}<p:presentation xmlns:a="{A}" xmlns:r="{R}" xmlns:p="{P}"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:notesMasterIdLst><p:notesMasterId r:id="rId2"/></p:notesMasterIdLst><p:sldIdLst>{slides}</p:sldIdLst><p:sldSz cx="{width}" cy="{height}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>"#
        ))?;
        self.text(
            "ppt/_rels/presentation.xml.rels",
            &relationships(&relations),
        )?;
        let mut content = format!(
            r#"{XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>"#
        );
        for extension in &self.media {
            let content_type = match *extension {
                "svg" => "image/svg+xml".to_owned(),
                other => format!("image/{other}"),
            };
            write!(
                content,
                r#"<Default Extension="{extension}" ContentType="{content_type}"/>"#
            )
            .unwrap();
        }
        if self.chart_count > 0 {
            write!(
                content,
                r#"<Default Extension="xlsx" ContentType="{}"/>"#,
                spreadsheet::CONTENT_TYPE,
            )
            .unwrap();
        }
        for (path, kind) in &self.overrides {
            write!(
                content,
                r#"<Override PartName="/{path}" ContentType="{kind}"/>"#
            )
            .unwrap();
        }
        content.push_str("</Types>");
        self.text("[Content_Types].xml", &content)?;
        self.zip
            .finish()
            .map(|output| output.into_inner())
            .map_err(|_| Error::Package)
    }

    fn xml(&mut self, name: &str, kind: &'static str, data: &str) -> Result<(), Error> {
        self.overrides.push((name.into(), kind));
        self.text(name, data)
    }

    fn text(&mut self, name: &str, data: &str) -> Result<(), Error> {
        self.binary(name, data.as_bytes())
    }

    fn binary(&mut self, name: &str, data: &[u8]) -> Result<(), Error> {
        self.total_bytes = self.total_bytes.saturating_add(data.len());
        if self.total_bytes > MAX_ASSETS + 32 * 1024 * 1024 {
            return Err(Error::SizeLimit);
        }
        self.zip
            .start_file(
                name,
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
            )
            .map_err(|_| Error::Package)?;
        self.zip.write_all(data).map_err(|_| Error::Package)?;
        Ok(())
    }
}

pub(crate) fn relationships(items: &[String]) -> String {
    format!(
        r#"{XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{}</Relationships>"#,
        items.concat()
    )
}

pub(crate) fn relationship(id: usize, kind: &str, target: &str) -> String {
    format!(r#"<Relationship Id="rId{id}" Type="{R}/{kind}" Target="{target}"/>"#)
}

fn theme() -> String {
    let colours = [
        ("dk1", "000000"),
        ("lt1", "FFFFFF"),
        ("dk2", "19324C"),
        ("lt2", "F0F4F8"),
        ("accent1", "14737C"),
        ("accent2", "DB8B58"),
        ("accent3", "546983"),
        ("accent4", "345174"),
        ("accent5", "266858"),
        ("accent6", "C6AD71"),
        ("hlink", "1254A3"),
        ("folHlink", "7A618D"),
    ]
    .into_iter()
    .map(|(tag, colour)| format!(r#"<a:{tag}><a:srgbClr val="{colour}"/></a:{tag}>"#))
    .collect::<String>();
    let fonts=["majorFont","minorFont"].into_iter().map(|tag|format!(r#"<a:{tag}><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:{tag}>"#)).collect::<String>();
    let fill = r#"<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>"#;
    let fills = fill.repeat(3);
    let lines = format!(r#"<a:ln w="12700">{fill}<a:prstDash val="solid"/></a:ln>"#).repeat(3);
    let effects = "<a:effectStyle><a:effectLst/></a:effectStyle>".repeat(3);
    format!(
        r#"{XML}<a:theme xmlns:a="{A}" name="Molecule"><a:themeElements><a:clrScheme name="Molecule">{colours}</a:clrScheme><a:fontScheme name="Molecule">{fonts}</a:fontScheme><a:fmtScheme name="Molecule"><a:fillStyleLst>{fills}</a:fillStyleLst><a:lnStyleLst>{lines}</a:lnStyleLst><a:effectStyleLst>{effects}</a:effectStyleLst><a:bgFillStyleLst>{fills}</a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>"#
    )
}
