//! PDF page rasterization backed by Poppler's `pdftoppm` CLI.

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use lopdf::{Document, Object, ObjectId};
use molecule_api::{
    http::{HttpError, ServiceError},
    pdf::Rasterize,
    screenshots::Format,
};
use tokio::{process::Command, time};

use crate::{
    chromium_screenshot::image_dimensions,
    screenshot::{MAX_PIXELS, MAX_RESULT_BYTES, matches_format},
};

const MAX_PDF_BYTES: usize = 32 * 1024 * 1024;
const MAX_RASTER_PAGES: usize = 100;
const MAX_TOTAL_RASTER_BYTES: usize = 64 * 1024 * 1024;

type Result<T> = std::result::Result<T, ServiceError>;

#[derive(Clone, Copy)]
struct PageBoundary {
    width_pt: f64,
    height_pt: f64,
    rotation: i64,
}

#[derive(Clone, Copy)]
struct PlannedPage {
    page_number: u32,
    width: u32,
    height: u32,
}

/// Locate `pdftoppm` on `PATH`, returning an absolute executable path when installed.
pub(crate) fn find_poppler() -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join("pdftoppm");
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn is_executable_file(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub(crate) async fn to_images(
    poppler: Option<&Path>,
    pdf: &[u8],
    options: Option<&Rasterize>,
    timeout: Duration,
) -> Result<Vec<Vec<u8>>> {
    let Some(poppler) = poppler else {
        return Err(ServiceError::refused(
            501,
            Some("pdf.error.toImagesNotSupported"),
        ));
    };
    if pdf.len() > MAX_PDF_BYTES {
        return Err(crate::input_too_large());
    }
    if !pdf.starts_with(b"%PDF-") {
        return Err(crate::invalid_input());
    }

    let options = options.cloned().unwrap_or_default();
    let format = options.format.unwrap_or(Format::Png);
    let dpi = options.dpi.unwrap_or(150);
    let quality = options.quality.unwrap_or(80);
    if !(1..=1200).contains(&dpi) || (format == Format::Jpeg && !(1..=100).contains(&quality)) {
        return Err(crate::invalid_input());
    }
    if let Some(pages) = &options.pages
        && pages.len() > MAX_RASTER_PAGES
    {
        return Err(crate::input_too_large());
    }

    let owned_pdf = pdf.to_vec();
    let boundaries = tokio::task::spawn_blocking(move || parse_page_boundaries(&owned_pdf))
        .await
        .map_err(|_| HttpError::Unavailable)??;

    let selected_numbers: Vec<u32> = match options.pages {
        None => {
            if boundaries.len() > MAX_RASTER_PAGES {
                return Err(crate::input_too_large());
            }
            (1..=boundaries.len() as u32).collect()
        }
        Some(pages) => pages
            .into_iter()
            .filter(|&number| number >= 1 && (number as usize) <= boundaries.len())
            .collect(),
    };

    let mut plan = Vec::with_capacity(selected_numbers.len());
    for page_number in selected_numbers {
        let boundary = boundaries[(page_number - 1) as usize];
        // Match the PDF.js viewport CSS pixel scale and canvas rounding (Go raster.go parity).
        let mut width = (boundary.width_pt * f64::from(dpi) / 96.0).round().max(1.0);
        let mut height = (boundary.height_pt * f64::from(dpi) / 96.0)
            .round()
            .max(1.0);
        if boundary.rotation.rem_euclid(180) != 0 {
            std::mem::swap(&mut width, &mut height);
        }
        if !width.is_finite()
            || !height.is_finite()
            || width * height > MAX_PIXELS as f64
            || width > f64::from(u32::MAX)
            || height > f64::from(u32::MAX)
        {
            return Err(crate::input_too_large());
        }
        plan.push(PlannedPage {
            page_number,
            width: width as u32,
            height: height as u32,
        });
    }

    if plan.is_empty() {
        return Ok(Vec::new());
    }

    let poppler = poppler.to_path_buf();
    let pdf_bytes = pdf.to_vec();
    time::timeout(timeout, async move {
        let work_dir = tempfile::Builder::new()
            .prefix("rust-pdftoppm-")
            .tempdir()
            .map_err(|_| HttpError::Unavailable)?;
        let input_path = work_dir.path().join("input.pdf");
        tokio::fs::write(&input_path, &pdf_bytes)
            .await
            .map_err(|_| HttpError::Unavailable)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = tokio::fs::set_permissions(&input_path, std::fs::Permissions::from_mode(0o600))
                .await;
        }

        let mut images = Vec::with_capacity(plan.len());
        let mut remaining_bytes = MAX_TOTAL_RASTER_BYTES;
        for (slot, page) in plan.into_iter().enumerate() {
            let limit = remaining_bytes.min(MAX_RESULT_BYTES);
            if limit == 0 {
                return Err(crate::input_too_large());
            }
            let prefix = work_dir.path().join(format!("page-{slot}"));
            let output_file = match format {
                Format::Png => work_dir.path().join(format!("page-{slot}.png")),
                Format::Jpeg => work_dir.path().join(format!("page-{slot}.jpg")),
            };
            let bytes = raster_page(
                &poppler,
                &input_path,
                &prefix,
                &output_file,
                page,
                format,
                quality,
                limit,
            )
            .await?;
            remaining_bytes = remaining_bytes.saturating_sub(bytes.len());
            images.push(bytes);
        }
        Ok(images)
    })
    .await
    .map_err(|_| HttpError::TimedOut)?
}

#[allow(clippy::too_many_arguments)]
async fn raster_page(
    poppler: &Path,
    input_path: &Path,
    output_prefix: &Path,
    output_file: &Path,
    page: PlannedPage,
    format: Format,
    quality: u8,
    limit: usize,
) -> Result<Vec<u8>> {
    let index = page.page_number.to_string();
    let width = page.width.to_string();
    let height = page.height.to_string();
    let mut command = Command::new(poppler);
    command
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LANG", "C.UTF-8")
        .env("TZ", "UTC")
        .args([
            "-f",
            &index,
            "-l",
            &index,
            "-singlefile",
            "-cropbox",
            "-scale-dimension-before-rotation",
            "-scale-to-x",
            &width,
            "-scale-to-y",
            &height,
        ]);
    match format {
        Format::Jpeg => {
            command.args(["-jpeg", "-jpegopt", &format!("quality={quality}")]);
        }
        Format::Png => {
            command.arg("-png");
        }
    }
    command
        .arg(input_path)
        .arg(output_prefix)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let status = command.status().await.map_err(|_| HttpError::Unavailable)?;
    if !status.success() {
        return Err(crate::invalid_input());
    }

    let metadata = tokio::fs::metadata(output_file)
        .await
        .map_err(|_| HttpError::InvalidResponse)?;
    if metadata.len() as usize > limit {
        let _ = tokio::fs::remove_file(output_file).await;
        return Err(crate::input_too_large());
    }
    let bytes = tokio::fs::read(output_file)
        .await
        .map_err(|_| HttpError::InvalidResponse)?;
    let _ = tokio::fs::remove_file(output_file).await;
    if bytes.len() > limit {
        return Err(crate::input_too_large());
    }
    if !matches_format(&bytes, format)
        || image_dimensions(&bytes) != Some((page.width, page.height))
    {
        return Err(HttpError::InvalidResponse.into());
    }
    Ok(bytes)
}

fn parse_page_boundaries(bytes: &[u8]) -> Result<Vec<PageBoundary>> {
    let doc = Document::load_mem(bytes).map_err(|_| crate::invalid_input())?;
    if doc.is_encrypted() {
        return Err(crate::invalid_input());
    }
    let pages = doc.get_pages();
    let mut boundaries = Vec::with_capacity(pages.len());
    for id in pages.into_values() {
        let rect = inherited(&doc, id, b"CropBox")
            .or_else(|| inherited(&doc, id, b"MediaBox"))
            .and_then(|value| deref(&doc, value))
            .and_then(|value| value.as_array().ok())
            .ok_or_else(crate::invalid_input)?;
        let [x0, y0, x1, y1] = rect.as_slice() else {
            return Err(crate::invalid_input());
        };
        let coord = |obj: &Object| -> Result<f64> {
            match obj {
                Object::Integer(v) => Ok(*v as f64),
                Object::Real(v) => Ok(f64::from(*v)),
                _ => Err(crate::invalid_input()),
            }
        };
        let width_pt = (coord(x1)? - coord(x0)?).abs();
        let height_pt = (coord(y1)? - coord(y0)?).abs();
        if !width_pt.is_finite() || !height_pt.is_finite() || width_pt <= 0.0 || height_pt <= 0.0 {
            return Err(crate::invalid_input());
        }
        let rotation = inherited(&doc, id, b"Rotate")
            .and_then(|value| deref(&doc, value))
            .and_then(|value| value.as_i64().ok())
            .unwrap_or(0);
        boundaries.push(PageBoundary {
            width_pt,
            height_pt,
            rotation,
        });
    }
    Ok(boundaries)
}

fn inherited<'a>(doc: &'a Document, mut page: ObjectId, key: &[u8]) -> Option<&'a Object> {
    for _ in 0..64 {
        let dict = doc.get_dictionary(page).ok()?;
        if let Ok(value) = dict.get(key) {
            return Some(value);
        }
        page = dict.get(b"Parent").ok()?.as_reference().ok()?;
    }
    None
}

fn deref<'a>(doc: &'a Document, value: &'a Object) -> Option<&'a Object> {
    if let Ok(reference) = value.as_reference() {
        doc.get_object(reference).ok()
    } else {
        Some(value)
    }
}
