use std::{io::Cursor, num::NonZeroU32, sync::Arc};

use image::{DynamicImage, GenericImageView, ImageFormat, Rgba, RgbaImage};
use molecule_api::{
    bond::Registry,
    http::HttpError,
    image::{Crop, Format, IMAGE, ImageProvider, Optimize, Resize, Rotate},
};
use molecule_api_image_jimp::{NativeImage, SUPPORTED_FORMATS};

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
