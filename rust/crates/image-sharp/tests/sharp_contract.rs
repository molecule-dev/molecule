use std::num::NonZeroU32;

use image::{
    ImageEncoder, RgbaImage,
    codecs::{jpeg::JpegEncoder, png::PngEncoder},
};
use molecule_api::image::{Crop, Fit, Format, ImageProvider, Optimize, Resize, Rotate};
use molecule_api_image_sharp::{Config, NativeSharp};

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
    let mut jpeg = Vec::new();
    JpegEncoder::new(&mut jpeg)
        .encode(&pixels, 4, 2, image::ExtendedColorType::Rgb8)
        .unwrap();
    let exif = [
        b'E', b'x', b'i', b'f', 0, 0, b'I', b'I', 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0,
        0, 0, 6, 0, 0, 0, 0, 0, 0, 0,
    ];
    let app1 = [0xff, 0xe1, 0, (exif.len() + 2) as u8];
    [&jpeg[..2], &app1, &exif, &jpeg[2..]].concat()
}
