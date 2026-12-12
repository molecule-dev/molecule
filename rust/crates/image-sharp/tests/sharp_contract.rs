use std::{io::Write, num::NonZeroU32, path::Path, process::Command};

use image::{
    ImageEncoder, RgbaImage,
    codecs::{jpeg::JpegEncoder, png::PngEncoder},
};
use molecule_api::image::{Crop, Fit, Format, ImageProvider, Optimize, Resize, Rotate};
use molecule_api_image_sharp::{Config, NativeSharp};
use serde_json::{Value, json};

#[tokio::test]
async fn sharp_rejects_invalid_codecs_and_limits_before_starting_an_image_process() {
    let provider = NativeSharp::default();
    assert!(provider.metadata(b"").await.is_err());
    assert!(provider.metadata(b"not a supported image").await.is_err());
    assert!(
        NativeSharp::new(Config {
            jpeg_quality: 0,
            ..Config::default()
        })
        .is_err()
    );
    assert!(
        NativeSharp::new(Config {
            png_compression: 10,
            ..Config::default()
        })
        .is_err()
    );
    let image = png();
    assert!(
        provider
            .rotate(
                &image,
                Rotate {
                    angle: f64::NAN,
                    background: None
                }
            )
            .await
            .is_err()
    );
    assert!(
        provider
            .rotate(
                &image,
                Rotate {
                    angle: 45.0,
                    background: Some("not a color with a slash/".into())
                }
            )
            .await
            .is_err()
    );
}

#[tokio::test]
#[ignore = "requires the native ImageMagick 7 process"]
async fn sharp_native_preserves_geometry_across_formats_and_strips_exif_on_optimize() {
    let provider = NativeSharp::default();
    let original = png();
    let raw = provider.metadata(&original).await.unwrap();
    assert_eq!((raw.width, raw.height, raw.size), (4, 2, original.len()));
    assert!(raw.has_alpha);
    let scaled = provider
        .resize(
            &original,
            Resize {
                width: NonZeroU32::new(6),
                height: NonZeroU32::new(4),
                fit: Some(Fit::Contain),
                background: Some("#6496c8".into()),
                ..Resize::default()
            },
        )
        .await
        .unwrap();
    let colors = image::load_from_memory(&scaled).unwrap().to_rgba8();
    assert_eq!(colors.dimensions(), (6, 4));
    let padded_removed = provider
        .thumbnail(&original, NonZeroU32::new(3).unwrap())
        .await
        .unwrap();
    assert_eq!(
        image::load_from_memory(&padded_removed)
            .unwrap()
            .to_rgba8()
            .dimensions(),
        (3, 3)
    );
    let crop = provider
        .crop(
            &original,
            Crop {
                left: 3,
                top: 0,
                width: NonZeroU32::MIN,
                height: NonZeroU32::MIN,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        image::load_from_memory(&crop)
            .unwrap()
            .to_rgba8()
            .dimensions(),
        (1, 1)
    );

    for format in [
        Format::Jpeg,
        Format::Png,
        Format::Webp,
        Format::Avif,
        Format::Gif,
        Format::Tiff,
    ] {
        let encoded = provider
            .convert(&original, format, Some(88))
            .await
            .unwrap_or_else(|error| panic!("{} encode failed: {error}", format.as_str()));
        let meta = provider
            .metadata(&encoded)
            .await
            .unwrap_or_else(|error| panic!("{} metadata failed: {error}", format.as_str()));
        assert_eq!(
            (meta.width, meta.height, meta.format.as_str()),
            (4, 2, format.as_str())
        );
    }

    let photograph = oriented_jpeg();
    assert_eq!(
        provider.metadata(&photograph).await.unwrap().orientation,
        Some(6)
    );
    let optimized = provider
        .optimize(
            &photograph,
            Some(Optimize {
                format: Some(Format::Png),
                ..Optimize::default()
            }),
        )
        .await
        .unwrap();
    let optimized = provider.metadata(&optimized).await.unwrap();
    assert_eq!(
        (optimized.width, optimized.height, optimized.orientation),
        (2, 4, None)
    );
    let reflected = provider.flop(&original).await.unwrap();
    let reflected = image::load_from_memory(&reflected).unwrap().to_rgba8();
    assert_eq!(reflected.get_pixel(0, 0).0, [231, 32, 12, 255]);
    let flipped = provider.flip(&original).await.unwrap();
    let flipped = image::load_from_memory(&flipped).unwrap().to_rgba8();
    assert_eq!(flipped.get_pixel(0, 0).0, [0, 0, 0, 0]);
}

#[tokio::test]
#[ignore = "requires ImageMagick 7 and the exact published Sharp provider"]
async fn sharp_thumbnail_matches_published_orientation_and_metadata_behavior() {
    let module = std::env::var_os("MOLECULE_TEST_SHARP_JS_MODULE")
        .expect("set MOLECULE_TEST_SHARP_JS_MODULE to the published entry");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/sharp-reference.mjs");
    let photo = oriented_stripes();
    let mut input = tempfile::NamedTempFile::new().unwrap();
    input.write_all(&photo).unwrap();
    let reference = Command::new("node")
        .arg(fixture)
        .arg(module)
        .arg(input.path())
        .output()
        .unwrap();
    assert!(reference.status.success(), "published Sharp fixture failed");
    let reference: Value = serde_json::from_slice(&reference.stdout).unwrap();

    let provider = NativeSharp::default();
    let metadata = provider.metadata(&photo).await.unwrap();
    let resized = provider
        .resize(
            &photo,
            Resize {
                width: NonZeroU32::new(2),
                ..Resize::default()
            },
        )
        .await
        .unwrap();
    let resized = provider.metadata(&resized).await.unwrap();
    let retaining = NativeSharp::new(Config {
        strip_metadata: false,
        ..Config::default()
    })
    .unwrap();
    let thumbnail = retaining
        .thumbnail(&photo, NonZeroU32::new(3).unwrap())
        .await
        .unwrap();
    let meta = retaining.metadata(&thumbnail).await.unwrap();
    let pixels = image::load_from_memory(&thumbnail).unwrap().to_rgb8();
    let is_red = |x, y| {
        let [red, _, blue] = pixels.get_pixel(x, y).0;
        red > blue
    };
    assert_eq!(
        json!({
            "input": [metadata.width, metadata.height, metadata.orientation.unwrap_or(0)],
            "resize": [resized.width, resized.height, resized.orientation.unwrap_or(0)],
            "thumbnail": [meta.width, meta.height, meta.orientation.unwrap_or(0)],
            "thumbnailRed": [is_red(0, 0), is_red(2, 0), is_red(0, 2), is_red(2, 2)],
        }),
        reference
    );
}

fn png() -> Vec<u8> {
    let image = RgbaImage::from_fn(4, 2, |x, y| {
        let pixel = match (x, y) {
            (0, 0) => [23, 81, 248, 255],
            (3, 0) => [231, 32, 12, 255],
            _ => [0, 0, 0, 0],
        };
        image::Rgba(pixel)
    });
    let mut encoded = Vec::new();
    PngEncoder::new(&mut encoded)
        .write_image(image.as_raw(), 4, 2, image::ExtendedColorType::Rgba8)
        .unwrap();
    encoded
}

fn oriented_jpeg() -> Vec<u8> {
    let pixels = [100u8; 24];
    orientation_six(&pixels)
}

fn oriented_stripes() -> Vec<u8> {
    let image = image::RgbImage::from_fn(4, 2, |x, _| {
        image::Rgb(if x < 2 { [250, 30, 20] } else { [20, 30, 250] })
    });
    orientation_six(image.as_raw())
}

fn orientation_six(pixels: &[u8]) -> Vec<u8> {
    let mut jpeg = Vec::new();
    JpegEncoder::new(&mut jpeg)
        .encode(pixels, 4, 2, image::ExtendedColorType::Rgb8)
        .unwrap();
    let exif = [
        b'E', b'x', b'i', b'f', 0, 0, b'I', b'I', 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0,
        0, 0, 6, 0, 0, 0, 0, 0, 0, 0,
    ];
    let app1 = [0xff, 0xe1, 0, (exif.len() + 2) as u8];
    [&jpeg[..2], &app1, &exif, &jpeg[2..]].concat()
}

#[cfg(unix)]
#[tokio::test]
async fn sharp_stub_covers_metadata_resize_crop_convert_thumbnail_optimize_and_orientation() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let log_path = dir.path().join("invocations.log");
    let meta_path = dir.path().join("meta.txt");
    let png_path = dir.path().join("sample.png");
    let stub_path = dir.path().join("magick-stub");

    let sample_png = png();
    std::fs::write(&png_path, &sample_png).unwrap();
    std::fs::write(
        &meta_path,
        "100|50|srgba|100|PixelsPerCentimeter|RightTop\n",
    )
    .unwrap();

    let script = format!(
        "#!/bin/sh\n\
         echo \"ARGS:$*\" >> \"{log}\"\n\
         echo \"HAS_TEMP:${{MAGICK_TEMPORARY_PATH:+yes}}\" >> \"{log}\"\n\
         cat >/dev/null\n\
         if [ \"$1\" = \"identify\" ]; then\n\
           cat \"{meta}\"\n\
         else\n\
           cat \"{sample}\"\n\
         fi\n",
        log = log_path.display(),
        meta = meta_path.display(),
        sample = png_path.display(),
    );
    std::fs::write(&stub_path, script).unwrap();
    let mut perms = std::fs::metadata(&stub_path).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&stub_path, perms).unwrap();

    // Relative executable paths are rejected.
    assert!(
        NativeSharp::default()
            .with_executable("magick".into())
            .is_err()
    );

    let provider = NativeSharp::new(Config {
        jpeg_quality: 85,
        webp_quality: 75,
        avif_quality: 55,
        png_compression: 4,
        strip_metadata: false,
        progressive: true,
        max_pixels: 500_000,
    })
    .unwrap()
    .with_executable(stub_path.clone())
    .unwrap();

    // 1. Metadata: bare IM7 channel name, PixelsPerCentimeter -> DPI, trimmed orientation.
    let meta = provider.metadata(&sample_png).await.unwrap();
    assert_eq!(meta.width, 100);
    assert_eq!(meta.height, 50);
    assert_eq!(meta.channels, Some(4));
    assert!(meta.has_alpha);
    assert_eq!(meta.density, Some(254));
    assert_eq!(meta.orientation, Some(6));
    assert_eq!(meta.format, "png");
    assert_eq!(meta.size, sample_png.len());

    // Bare grayscale without alpha and invalid density produce None density and channels=1.
    std::fs::write(&meta_path, "20|10|gray|0|Undefined|Undefined\n").unwrap();
    let gray = provider.metadata(&sample_png).await.unwrap();
    assert_eq!(gray.channels, Some(1));
    assert!(!gray.has_alpha);
    assert_eq!(gray.density, None);
    assert_eq!(gray.orientation, None);

    // 2. Resize with EXIF orientation 6 swaps 100x50 -> 50x100, plus all Fit modes & without_enlargement.
    std::fs::write(&meta_path, "100|50|srgb|72|PixelsPerInch|RightTop\n").unwrap();
    std::fs::write(&log_path, "").unwrap();
    let _ = provider
        .resize(
            &sample_png,
            Resize {
                width: NonZeroU32::new(200),
                height: NonZeroU32::new(200),
                fit: Some(Fit::Contain),
                without_enlargement: Some(true),
                ..Resize::default()
            },
        )
        .await
        .unwrap();
    let log = std::fs::read_to_string(&log_path).unwrap();
    assert!(log.contains("-auto-orient"));
    // Oriented size is 50x100; without_enlargement=true on Fit::Contain must NOT pad to 200x200!
    assert!(log.contains("-resize 50x100!"));
    assert!(!log.contains("-extent 200x200"));
    assert!(log.contains("HAS_TEMP:yes"));

    // Fit::Contain scaling down pads with -extent and background color.
    std::fs::write(&log_path, "").unwrap();
    let _ = provider
        .resize(
            &sample_png,
            Resize {
                width: NonZeroU32::new(40),
                height: NonZeroU32::new(40),
                fit: Some(Fit::Contain),
                background: Some("#ffffff".into()),
                ..Resize::default()
            },
        )
        .await
        .unwrap();
    let log = std::fs::read_to_string(&log_path).unwrap();
    assert!(log.contains("-resize 20x40!"));
    assert!(log.contains("-background #ffffff -gravity center -extent 40x40"));

    // Fit::Fill, Fit::Inside, Fit::Outside, Fit::Cover.
    for (fit, expected_resize) in [
        (Fit::Fill, "-resize 40x40!"),
        (Fit::Inside, "-resize 20x40!"),
        (Fit::Outside, "-resize 40x80!"),
        (Fit::Cover, "-resize 40x80!"),
    ] {
        std::fs::write(&log_path, "").unwrap();
        let _ = provider
            .resize(
                &sample_png,
                Resize {
                    width: NonZeroU32::new(40),
                    height: NonZeroU32::new(40),
                    fit: Some(fit),
                    ..Resize::default()
                },
            )
            .await
            .unwrap();
        let log = std::fs::read_to_string(&log_path).unwrap();
        assert!(
            log.contains(expected_resize),
            "fit {fit:?} missing {expected_resize} in {log}"
        );
    }

    // Custom max_pixels rejects an intermediate resize exceeding 500_000 pixels.
    assert!(
        provider
            .resize(
                &sample_png,
                Resize {
                    width: NonZeroU32::new(1000),
                    height: NonZeroU32::new(1000),
                    fit: Some(Fit::Fill),
                    ..Resize::default()
                },
            )
            .await
            .is_err()
    );

    // 3. Crop bounds checks & valid crop arguments.
    assert!(
        provider
            .crop(
                &sample_png,
                Crop {
                    left: 90,
                    top: 0,
                    width: NonZeroU32::new(20).unwrap(),
                    height: NonZeroU32::new(10).unwrap(),
                },
            )
            .await
            .is_err()
    );
    std::fs::write(&log_path, "").unwrap();
    let _ = provider
        .crop(
            &sample_png,
            Crop {
                left: 10,
                top: 5,
                width: NonZeroU32::new(20).unwrap(),
                height: NonZeroU32::new(15).unwrap(),
            },
        )
        .await
        .unwrap();
    assert!(
        std::fs::read_to_string(&log_path)
            .unwrap()
            .contains("-crop 20x15+10+5 +repage")
    );

    // 4. Thumbnail skips -auto-orient and forces -strip even when config.strip_metadata=false.
    std::fs::write(&log_path, "").unwrap();
    let _ = provider
        .thumbnail(&sample_png, NonZeroU32::new(32).unwrap())
        .await
        .unwrap();
    let log = std::fs::read_to_string(&log_path).unwrap();
    assert!(!log.contains("-auto-orient"));
    assert!(log.contains("-strip -orient Undefined"));
    assert!(log.contains("-extent 32x32"));

    // 5. Convert: JPEG alpha flatten, AVIF invalid quality rejected before IM, valid AVIF runs real ravif!
    std::fs::write(&log_path, "").unwrap();
    let _ = provider
        .convert(&sample_png, Format::Jpeg, Some(91))
        .await
        .unwrap();
    let log = std::fs::read_to_string(&log_path).unwrap();
    assert!(log.contains("-interlace Plane"));
    assert!(log.contains("-quality 91 -background black -alpha remove jpeg:-"));

    assert!(
        provider
            .convert(&sample_png, Format::Avif, Some(0))
            .await
            .is_err()
    );
    std::fs::write(&log_path, "").unwrap();
    let avif_bytes = provider
        .convert(&sample_png, Format::Avif, Some(60))
        .await
        .unwrap();
    let log = std::fs::read_to_string(&log_path).unwrap();
    assert!(!log.contains("-interlace Plane"));
    assert!(log.contains("png:compression-level=1 png:-"));
    assert_eq!(
        image::guess_format(&avif_bytes).unwrap(),
        image::ImageFormat::Avif
    );

    // 6. Optimize overrides, rotate, flip, flop.
    std::fs::write(&log_path, "").unwrap();
    let _ = provider
        .optimize(
            &sample_png,
            Some(Optimize {
                format: Some(Format::Webp),
                quality: Some(77),
                progressive: Some(false),
                strip_metadata: Some(true),
            }),
        )
        .await
        .unwrap();
    let log = std::fs::read_to_string(&log_path).unwrap();
    assert!(log.contains("-auto-orient -strip -orient Undefined -quality 77 webp:-"));

    std::fs::write(&log_path, "").unwrap();
    let _ = provider
        .rotate(
            &sample_png,
            Rotate {
                angle: -90.0,
                background: Some("white".into()),
            },
        )
        .await
        .unwrap();
    let _ = provider.flip(&sample_png).await.unwrap();
    let _ = provider.flop(&sample_png).await.unwrap();
    let log = std::fs::read_to_string(&log_path).unwrap();
    assert!(log.contains("-background white -rotate 270"));
    assert!(log.contains("-flip"));
    assert!(log.contains("-flop"));
}
