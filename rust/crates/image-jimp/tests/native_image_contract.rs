use std::{io::Cursor, num::NonZeroU32, sync::Arc};

use image::{DynamicImage, GenericImageView, ImageFormat, Rgba, RgbaImage};
use molecule_api::{
    bond::Registry,
    http::HttpError,
    image::{Crop, Format, IMAGE, ImageProvider, Optimize, Resize, Rotate},
};
use molecule_api_image_jimp::{Config, NativeImage, SUPPORTED_FORMATS, get_supported_formats};

#[tokio::test]
async fn native_image_jimp_dimensions_metadata_crop_and_flips_use_real_decoded_pixels() {
    let registry = Registry::default();
    registry.bond(IMAGE, Arc::new(NativeImage::default()));
    let provider = registry.require(IMAGE).unwrap();
    let input = fixture();
    let meta = provider.metadata(&input).await.unwrap();
    assert_eq!(
        (
            meta.width,
            meta.height,
            meta.format.as_str(),
            meta.size,
            meta.has_alpha
        ),
        (4, 2, "png", input.len(), true)
    );
    let resized = provider
        .resize(
            &input,
            Resize {
                width: NonZeroU32::new(8),
                ..Resize::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        image::load_from_memory(&resized).unwrap().dimensions(),
        (8, 4)
    );
    let exact = provider
        .resize(
            &input,
            Resize {
                width: NonZeroU32::new(5),
                height: NonZeroU32::new(3),
                ..Resize::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        image::load_from_memory(&exact).unwrap().dimensions(),
        (5, 3)
    );
    let cropped = provider
        .crop(
            &input,
            Crop {
                left: 1,
                top: 0,
                width: NonZeroU32::new(2).unwrap(),
                height: NonZeroU32::MIN,
            },
        )
        .await
        .unwrap();
    let cropped = image::load_from_memory(&cropped).unwrap();
    assert_eq!(cropped.dimensions(), (2, 1));
    assert_eq!(cropped.get_pixel(0, 0), Rgba([50, 0, 25, 255]));
    let square = provider
        .thumbnail(&input, NonZeroU32::new(2).unwrap())
        .await
        .unwrap();
    assert_eq!(
        image::load_from_memory(&square).unwrap().get_pixel(0, 0),
        Rgba([50, 0, 25, 255])
    );

    let vertical = provider.flip(&input).await.unwrap();
    assert_eq!(
        image::load_from_memory(&vertical).unwrap().get_pixel(0, 0),
        Rgba([0, 120, 25, 255])
    );
    let horizontal = provider.flop(&input).await.unwrap();
    assert_eq!(
        image::load_from_memory(&horizontal)
            .unwrap()
            .get_pixel(0, 0),
        Rgba([150, 0, 25, 255])
    );
    let right = provider
        .rotate(
            &input,
            Rotate {
                angle: 90.0,
                background: None,
            },
        )
        .await
        .unwrap();
    let right = image::load_from_memory(&right).unwrap();
    assert_eq!(right.dimensions(), (2, 4));
    assert_eq!(right.get_pixel(0, 0), Rgba([0, 120, 25, 255]));
    let diagonal = provider
        .rotate(
            &input,
            Rotate {
                angle: 45.0,
                background: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        image::load_from_memory(&diagonal).unwrap().dimensions(),
        (5, 5)
    );
}

#[tokio::test]
async fn native_image_jimp_advertises_real_codecs_and_rejects_unsupported_or_oversized_operations()
{
    let provider = NativeImage::new(78).unwrap();
    let input = fixture();
    assert_eq!(
        SUPPORTED_FORMATS,
        [Format::Jpeg, Format::Png, Format::Gif, Format::Tiff]
    );
    for (format, output, metadata) in [
        (Format::Jpeg, ImageFormat::Jpeg, "jpeg"),
        (Format::Png, ImageFormat::Png, "png"),
        (Format::Gif, ImageFormat::Gif, "gif"),
        (Format::Tiff, ImageFormat::Tiff, "tiff"),
    ] {
        let bytes = provider.convert(&input, format, Some(75)).await.unwrap();
        assert_eq!(image::guess_format(&bytes).unwrap(), output);
        assert_eq!(provider.metadata(&bytes).await.unwrap().format, metadata);
        assert_eq!(
            image::load_from_memory(&bytes).unwrap().dimensions(),
            (4, 2)
        );
    }
    let optimized = provider
        .optimize(
            &input,
            Some(Optimize {
                format: Some(Format::Jpeg),
                ..Optimize::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(image::guess_format(&optimized).unwrap(), ImageFormat::Jpeg);
    assert_eq!(
        provider
            .convert(b"unsupported input", Format::Avif, None)
            .await
            .unwrap_err()
            .kind,
        HttpError::Rejected(415)
    );
    assert_eq!(
        provider
            .convert(&input, Format::Webp, None)
            .await
            .unwrap_err()
            .kind,
        HttpError::Rejected(415)
    );
    assert_eq!(
        provider
            .thumbnail(&input, NonZeroU32::new(999_999).unwrap())
            .await
            .unwrap_err()
            .kind,
        HttpError::Rejected(400)
    );
    assert_eq!(
        provider
            .crop(
                &input,
                Crop {
                    left: 4,
                    top: 0,
                    width: NonZeroU32::MIN,
                    height: NonZeroU32::MIN
                }
            )
            .await
            .unwrap_err()
            .kind,
        HttpError::Rejected(400)
    );
}

fn fixture() -> Vec<u8> {
    let pixels = RgbaImage::from_fn(4, 2, |x, y| {
        Rgba([
            (x * 50) as u8,
            (y * 120) as u8,
            25,
            if x == 0 && y == 0 { 0 } else { 255 },
        ])
    });
    let mut bytes = Cursor::new(Vec::new());
    DynamicImage::from(pixels)
        .write_to(&mut bytes, ImageFormat::Png)
        .unwrap();
    bytes.into_inner()
}

#[tokio::test]
async fn native_image_jimp_sniffs_avif_avis_and_webp_inputs_and_covers_codec_edge_cases() {
    assert_eq!(get_supported_formats(), SUPPORTED_FORMATS);
    assert_eq!(
        NativeImage::new(0).unwrap_err().kind,
        HttpError::Rejected(400)
    );
    assert_eq!(
        NativeImage::new(101).unwrap_err().kind,
        HttpError::Rejected(400)
    );
    let provider = NativeImage::with_config(Config {
        default_jpeg_quality: 85,
    })
    .unwrap();

    // Unsupported WebP, AVIF (avif), and AVIF sequence (avis) inputs all fail early with 415.
    let webp_magic = b"RIFF\x00\x00\x00\x00WEBP";
    let avif_magic = b"\x00\x00\x00\x14ftypavif";
    let avis_magic = b"\x00\x00\x00\x14ftypavis";
    for magic in [
        webp_magic.as_slice(),
        avif_magic.as_slice(),
        avis_magic.as_slice(),
    ] {
        let meta_err = provider.metadata(magic).await.unwrap_err();
        assert_eq!(meta_err.kind, HttpError::Rejected(415));
        assert_eq!(
            meta_err.error_key.as_deref(),
            Some("image.error.unsupportedFormat")
        );

        let resize_err = provider
            .resize(
                magic,
                Resize {
                    width: NonZeroU32::new(4),
                    ..Resize::default()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(resize_err.kind, HttpError::Rejected(415));
        assert_eq!(
            resize_err.error_key.as_deref(),
            Some("image.error.unsupportedFormat")
        );
    }

    // Optimize validates output format BEFORE decoding invalid bytes.
    let opt_err = provider
        .optimize(
            b"not-an-image",
            Some(Optimize {
                format: Some(Format::Webp),
                ..Optimize::default()
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(opt_err.kind, HttpError::Rejected(415));
    assert_eq!(
        opt_err.error_key.as_deref(),
        Some("image.error.unsupportedFormat")
    );

    // Empty and corrupt buffers fail with 400.
    assert_eq!(
        provider.metadata(&[]).await.unwrap_err().kind,
        HttpError::Rejected(400)
    );
    assert_eq!(
        provider.metadata(b"not an image").await.unwrap_err().kind,
        HttpError::Rejected(400)
    );

    // Height-only and empty resize preserve proportions.
    let input = fixture();
    let by_height = provider
        .resize(
            &input,
            Resize {
                height: NonZeroU32::new(4),
                ..Resize::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        image::load_from_memory(&by_height).unwrap().dimensions(),
        (8, 4)
    );
    let unchanged = provider.resize(&input, Resize::default()).await.unwrap();
    assert_eq!(
        image::load_from_memory(&unchanged).unwrap().dimensions(),
        (4, 2)
    );

    // Optimize with None preserves PNG format; invalid quality rejected.
    let optimized_same = provider.optimize(&input, None).await.unwrap();
    assert_eq!(
        provider.metadata(&optimized_same).await.unwrap().format,
        "png"
    );
    assert_eq!(
        provider
            .convert(&input, Format::Jpeg, Some(0))
            .await
            .unwrap_err()
            .kind,
        HttpError::Rejected(400)
    );
    assert_eq!(
        provider
            .optimize(
                &input,
                Some(Optimize {
                    quality: Some(101),
                    ..Optimize::default()
                })
            )
            .await
            .unwrap_err()
            .kind,
        HttpError::Rejected(400)
    );

    // BMP decode + metadata format name == "bmp" + opaque has_alpha == false.
    let opaque = RgbaImage::from_fn(2, 4, |x, y| Rgba([(x * 80) as u8, (y * 50) as u8, 10, 255]));
    let mut bmp_bytes = Cursor::new(Vec::new());
    DynamicImage::from(opaque)
        .write_to(&mut bmp_bytes, ImageFormat::Bmp)
        .unwrap();
    let bmp_bytes = bmp_bytes.into_inner();
    let bmp_meta = provider.metadata(&bmp_bytes).await.unwrap();
    assert_eq!(
        (
            bmp_meta.width,
            bmp_meta.height,
            bmp_meta.format.as_str(),
            bmp_meta.has_alpha
        ),
        (2, 4, "bmp", false)
    );

    // Portrait thumbnail & rotation angles (0, 180, 270, -90, 360, NaN, Inf).
    let thumb = provider
        .thumbnail(&bmp_bytes, NonZeroU32::new(2).unwrap())
        .await
        .unwrap();
    assert_eq!(
        image::load_from_memory(&thumb).unwrap().dimensions(),
        (2, 2)
    );
    let rot_neg90 = provider
        .rotate(
            &input,
            Rotate {
                angle: -90.0,
                background: None,
            },
        )
        .await
        .unwrap();
    let rot_270 = provider
        .rotate(
            &input,
            Rotate {
                angle: 270.0,
                background: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        image::load_from_memory(&rot_neg90).unwrap().to_rgba8(),
        image::load_from_memory(&rot_270).unwrap().to_rgba8()
    );
    let rot_180 = provider
        .rotate(
            &input,
            Rotate {
                angle: 180.0,
                background: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        image::load_from_memory(&rot_180).unwrap().dimensions(),
        (4, 2)
    );
    for bad_angle in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        assert_eq!(
            provider
                .rotate(
                    &input,
                    Rotate {
                        angle: bad_angle,
                        background: None,
                    }
                )
                .await
                .unwrap_err()
                .kind,
            HttpError::Rejected(400)
        );
    }
}
