//! Offline OCR using a bounded native Tesseract subprocess.

use std::{
    io::{Cursor, ErrorKind},
    num::NonZeroUsize,
    path::PathBuf,
    process::Stdio,
    time::Duration,
};

use async_trait::async_trait;
use image::ImageReader;
use molecule_api::{
    http::HttpError,
    ocr::{Input, OcrProvider, OcrResult, Options, Page},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::Semaphore,
};

const TSV_HEADER: &str =
    "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext";
const MAX_IMAGE_PIXELS: u64 = 20_000_000;
const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;

pub struct Config {
    pub binary: PathBuf,
    pub traineddata: Option<PathBuf>,
    pub language: String,
    pub timeout: Duration,
    pub concurrency: NonZeroUsize,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            binary: "tesseract".into(),
            traineddata: None,
            language: "eng".into(),
            timeout: Duration::from_secs(30),
            concurrency: NonZeroUsize::new(2).expect("nonzero OCR concurrency"),
        }
    }
}

pub struct Tesseract {
    config: Config,
    permits: Semaphore,
}

impl Tesseract {
    pub fn new(config: Config) -> Result<Self, HttpError> {
        if !valid_language(&config.language)
            || config.binary.as_os_str().is_empty()
            || config.timeout.is_zero()
            || config.concurrency.get() > Semaphore::MAX_PERMITS
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let permits = Semaphore::new(config.concurrency.get());
        Ok(Self { config, permits })
    }

    async fn recognize_image(&self, data: &[u8], language: &str) -> Result<OcrResult, HttpError> {
        let _permit = self
            .permits
            .acquire()
            .await
            .map_err(|_| HttpError::Unavailable)?;
        let mut command = Command::new(&self.config.binary);
        command
            .env_clear()
            .env("OMP_THREAD_LIMIT", "1")
            .args(["stdin", "stdout", "--oem", "1", "-l", language])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if let Some(traineddata) = &self.config.traineddata {
            command.arg("--tessdata-dir").arg(traineddata);
        }
        let mut child = command
            .arg("tsv")
            .spawn()
            .map_err(|error| match error.kind() {
                ErrorKind::NotFound | ErrorKind::PermissionDenied => {
                    HttpError::InvalidConfiguration
                }
                _ => HttpError::Unavailable,
            })?;
        let mut stdin = child.stdin.take().ok_or(HttpError::InvalidResponse)?;
        let stdout = child.stdout.take().ok_or(HttpError::InvalidResponse)?;
        let write = async move {
            if let Err(error) = stdin.write_all(data).await
                && error.kind() != ErrorKind::BrokenPipe
            {
                return Err(HttpError::Unavailable);
            }
            Ok(())
        };
        let read = async move {
            let mut bytes = Vec::new();
            stdout
                .take((MAX_OUTPUT_BYTES + 1) as u64)
                .read_to_end(&mut bytes)
                .await
                .map_err(|_| HttpError::Unavailable)?;
            if bytes.len() > MAX_OUTPUT_BYTES {
                return Err(HttpError::InvalidResponse);
            }
            String::from_utf8(bytes).map_err(|_| HttpError::InvalidResponse)
        };
        let wait = async { child.wait().await.map_err(|_| HttpError::Unavailable) };
        let ((), output, status) = tokio::try_join!(write, read, wait)?;
        if !status.success() {
            return Err(HttpError::InvalidResponse);
        }
        parse_output(&output)
    }
}

#[async_trait]
impl OcrProvider for Tesseract {
    fn name(&self) -> &'static str {
        "tesseract"
    }

    async fn recognize(&self, image: Input<'_>, options: &Options) -> Result<OcrResult, HttpError> {
        let language = options.language.as_deref().unwrap_or(&self.config.language);
        if !valid_language(language) || image.data.is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        if image.data.len() > MAX_IMAGE_BYTES {
            return Err(HttpError::Rejected(413));
        }
        let reader = ImageReader::new(Cursor::new(image.data))
            .with_guessed_format()
            .map_err(|_| HttpError::InvalidRequest)?;
        let (width, height) = reader
            .into_dimensions()
            .map_err(|_| HttpError::InvalidRequest)?;
        if u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS {
            return Err(HttpError::Rejected(413));
        }
        tokio::time::timeout(
            self.config.timeout,
            self.recognize_image(image.data, language),
        )
        .await
        .map_err(|_| HttpError::TimedOut)?
    }
}

fn valid_language(language: &str) -> bool {
    (1..=64).contains(&language.len())
        && language.split(['+', '-']).all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        })
}

fn parse_output(output: &str) -> Result<OcrResult, HttpError> {
    let mut rows = output.lines();
    if rows.next() != Some(TSV_HEADER) {
        return Err(HttpError::InvalidResponse);
    }
    let mut text = String::new();
    let mut previous_group = None;
    let (mut confidence, mut words) = (0.0, 0_u32);
    for row in rows.filter(|row| row.starts_with("5\t")) {
        let fields: Vec<_> = row.splitn(12, '\t').collect();
        if fields.len() != 12 {
            return Err(HttpError::InvalidResponse);
        }
        let value: f64 = fields[10].parse().map_err(|_| HttpError::InvalidResponse)?;
        if !(0.0..=100.0).contains(&value) {
            return Err(HttpError::InvalidResponse);
        }
        let group = ((fields[1], fields[2], fields[3]), fields[4]);
        if let Some((paragraph, line)) = previous_group {
            let separator = if paragraph != group.0 {
                "\n\n"
            } else if line != group.1 {
                "\n"
            } else {
                " "
            };
            text.push_str(separator);
        }
        text.push_str(fields[11]);
        confidence += value;
        words += 1;
        previous_group = Some(group);
    }
    if !text.is_empty() {
        text.push('\n');
    }
    let confidence = (words > 0).then(|| confidence / (100.0 * f64::from(words)));
    Ok(OcrResult {
        pages: vec![Page {
            page_number: 1,
            text: text.clone(),
            confidence,
        }],
        text,
    })
}

#[cfg(test)]
mod tests {
    use super::{TSV_HEADER, parse_output};

    #[test]
    fn tesseract_tsv_preserves_lines_paragraphs_and_word_confidence() {
        let output = format!(
            "{TSV_HEADER}\n5\t1\t1\t1\t1\t1\t0\t0\t1\t1\t90\tRust\n5\t1\t1\t1\t1\t2\t0\t0\t1\t1\t80\tOCR\n5\t1\t1\t1\t2\t1\t0\t0\t1\t1\t90\tSecond\n5\t1\t1\t2\t1\t1\t0\t0\t1\t1\t100\tParagraph\n"
        );
        let result = parse_output(&output).unwrap();
        assert_eq!(result.text, "Rust OCR\nSecond\n\nParagraph\n");
        assert_eq!(result.pages[0].confidence, Some(0.9));
        assert!(parse_output("rust-invalid output").is_err());
    }
}
