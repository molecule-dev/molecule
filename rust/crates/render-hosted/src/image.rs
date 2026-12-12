use std::{num::NonZeroU32, time::Duration};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::{
    http::{HttpError, ServiceError},
    image::{Crop, Format, ImageProvider, Metadata, Optimize, Resize, Rotate},
    secrets::{Definitions, environment},
};
use molecule_api_http::hosted_services::{GatewayConfig, HostedClient, project_key_definition};
use serde::{Deserialize, Serialize};

use crate::{MISSING_KEY, base64_bound, decode, input_too_large, invalid_input};

pub use molecule_api_http::hosted_services::DEFAULT_SERVICES_URL;

pub const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_OPS: usize = 6;
const MAX_OUTPUT_BYTES: usize = 32 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = base64_bound(MAX_OUTPUT_BYTES) + 1024;

#[derive(Serialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum Operation {
    Resize(Resize),
    Crop(Crop),
    Convert {
        format: Format,
        #[serde(skip_serializing_if = "Option::is_none")]
        quality: Option<u8>,
    },
    Thumbnail {
        size: NonZeroU32,
    },
    Optimize(Optimize),
    Rotate(Rotate),
    Flip,
    Flop,
}

pub struct MoleculeImage {
    client: HostedClient,
}

pub struct Transform {
    pub image: Vec<u8>,
    pub mime_type: String,
    pub format: Format,
    pub width: u32,
    pub height: u32,
}

#[derive(Serialize)]
struct Request<'a> {
    image: String,
    ops: &'a [Operation],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Response {
    data: String,
    mime_type: String,
    format: Format,
    width: u32,
    height: u32,
    bytes: usize,
}

impl MoleculeImage {
    pub fn new(key: Option<&str>, mut config: GatewayConfig) -> Result<Self, HttpError> {
        config
            .services_url
            .truncate(config.services_url.trim_end_matches('/').len());
        Ok(Self {
            client: HostedClient::new(key, config)?,
        })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let key = environment("MOLECULE_API_KEY");
        let config = GatewayConfig {
            timeout: Duration::from_secs(30),
            ..GatewayConfig::from_env()
        };
        Self::new(key.as_ref().map(|value| value.expose()), config)
    }

    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(project_key_definition());
    }

    pub async fn transform(
        &self,
        input: &[u8],
        ops: &[Operation],
    ) -> Result<Transform, ServiceError> {
        if input.is_empty() {
            return Err(invalid_input());
        }
        if input.len() > MAX_IMAGE_BYTES || ops.len() > MAX_OPS {
            return Err(input_too_large());
        }
        if ops.is_empty() || !ops.iter().all(valid_op) {
            return Err(invalid_input());
        }
        let result: Response = self
            .client
            .post_with_limit(
                "image",
                "transform",
                &Request {
                    image: STANDARD.encode(input),
                    ops,
                },
                MISSING_KEY,
                MAX_RESPONSE_BYTES,
            )
            .await?;
        if result.width == 0
            || result.height == 0
            || result.mime_type.strip_prefix("image/") != Some(result.format.as_str())
        {
            return Err(HttpError::InvalidResponse.into());
        }
        let image = decode(&result.data, result.bytes, MAX_OUTPUT_BYTES)?;
        Ok(Transform {
            image,
            mime_type: result.mime_type,
            format: result.format,
            width: result.width,
            height: result.height,
        })
    }

    async fn single(&self, input: &[u8], op: Operation) -> Result<Vec<u8>, ServiceError> {
        Ok(self.transform(input, &[op]).await?.image)
    }
}

#[async_trait]
impl ImageProvider for MoleculeImage {
    async fn resize(&self, input: &[u8], options: Resize) -> Result<Vec<u8>, ServiceError> {
        self.single(input, Operation::Resize(options)).await
    }
    async fn crop(&self, input: &[u8], options: Crop) -> Result<Vec<u8>, ServiceError> {
        self.single(input, Operation::Crop(options)).await
    }
    async fn convert(
        &self,
        input: &[u8],
        format: Format,
        quality: Option<u8>,
    ) -> Result<Vec<u8>, ServiceError> {
        self.single(input, Operation::Convert { format, quality })
            .await
    }
    async fn thumbnail(&self, input: &[u8], size: NonZeroU32) -> Result<Vec<u8>, ServiceError> {
        self.single(input, Operation::Thumbnail { size }).await
    }
    async fn optimize(
        &self,
        input: &[u8],
        options: Option<Optimize>,
    ) -> Result<Vec<u8>, ServiceError> {
        self.single(input, Operation::Optimize(options.unwrap_or_default()))
            .await
    }
    async fn rotate(&self, input: &[u8], options: Rotate) -> Result<Vec<u8>, ServiceError> {
        self.single(input, Operation::Rotate(options)).await
    }
    async fn flip(&self, input: &[u8]) -> Result<Vec<u8>, ServiceError> {
        self.single(input, Operation::Flip).await
    }
    async fn flop(&self, input: &[u8]) -> Result<Vec<u8>, ServiceError> {
        self.single(input, Operation::Flop).await
    }
    async fn metadata(&self, _input: &[u8]) -> Result<Metadata, ServiceError> {
        Err(invalid_input())
    }
}

fn valid_op(op: &Operation) -> bool {
    match op {
        Operation::Resize(resize) => resize.width.is_some() || resize.height.is_some(),
        Operation::Convert { quality, .. } | Operation::Optimize(Optimize { quality, .. }) => {
            quality.is_none_or(|quality| (1..=100).contains(&quality))
        }
        Operation::Rotate(rotate) => rotate.angle.is_finite(),
        _ => true,
    }
}
