//! Native S3/Wasabi object-storage adapter.
//!
//! Keys handled by the trait methods and the low-level inherent methods are
//! FULL S3 keys (already including any configured prefix, but never the
//! bucket). Use S3Config::key / S3ObjectStorage::full_key / storage_key to
//! build them from logical media references without double-prefixing.
//! Credentials and presigned URLs are never logged.

use std::fmt;
use std::path::Path;

use aws_sdk_s3::config::{
    Credentials, Region, RequestChecksumCalculation, ResponseChecksumValidation,
};
use aws_sdk_s3::presigning::PresigningConfig;
use aws_sdk_s3::primitives::ByteStream;
use aws_sdk_s3::types::{CompletedMultipartUpload, CompletedPart};

use crate::application::error::AppError;
use crate::ports::object_storage::{
    MultipartObjectMetadata, MultipartPart, MultipartUploadStorage, ObjectKind, ObjectMetadata,
    ObjectStorage, validate_object_key,
};
use crate::server_config::S3Config;

#[derive(Clone)]
pub struct S3ObjectStorage {
    config: S3Config,
    client: aws_sdk_s3::Client,
}

impl fmt::Debug for S3ObjectStorage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("S3ObjectStorage")
            .field("endpoint", &self.config.endpoint)
            .field("region", &self.config.region)
            .field("bucket", &self.config.bucket)
            .field("prefix", &self.config.prefix)
            .finish()
    }
}

impl S3ObjectStorage {
    pub async fn new(config: &S3Config) -> Result<Self, AppError> {
        config
            .validate()
            .map_err(|error| AppError::Storage(format!("invalid S3 configuration: {error}")))?;
        let credentials = Credentials::new(
            config.access_key_id.clone(),
            config.secret_access_key.clone(),
            None,
            None,
            "dantalian",
        );
        let sdk_config = aws_sdk_s3::Config::builder()
            .behavior_version_latest()
            .endpoint_url(config.endpoint.clone())
            .region(Region::new(config.region.clone()))
            .credentials_provider(credentials)
            .force_path_style(true)
            .request_checksum_calculation(RequestChecksumCalculation::WhenRequired)
            .response_checksum_validation(ResponseChecksumValidation::WhenRequired)
            .build();
        // WhenRequired avoids default CRC32 checksum headers on requests,
        // which would otherwise be signed into browser presigned PUT URLs.
        Ok(Self {
            config: config.clone(),
            client: aws_sdk_s3::Client::from_conf(sdk_config),
        })
    }

    pub fn config(&self) -> &S3Config {
        &self.config
    }

    /// Full S3 key (with prefix) for a media object.
    pub fn full_key(
        &self,
        kind: ObjectKind,
        object_id: &str,
        extension: &str,
    ) -> Result<String, AppError> {
        self.config.key(kind, object_id, extension)
    }

    /// Full S3 key (with prefix) for a logical object key.
    pub fn storage_key(&self, logical: &str) -> Result<String, AppError> {
        self.config.storage_key(logical)
    }

    fn bucket(&self) -> &str {
        &self.config.bucket
    }

    fn presign_config(&self, ttl: std::time::Duration) -> Result<PresigningConfig, AppError> {
        PresigningConfig::builder()
            .expires_in(ttl)
            .build()
            .map_err(storage_error)
    }

    /// Streaming upload from a local file. key is a full S3 key.
    pub async fn put_file(
        &self,
        key: &str,
        content_type: &str,
        path: &Path,
    ) -> Result<(), AppError> {
        validate_object_key(key)?;
        let body = ByteStream::from_path(path).await.map_err(storage_error)?;
        let mut builder = self.client.put_object().bucket(self.bucket()).key(key);
        if !content_type.trim().is_empty() {
            builder = builder.content_type(content_type);
        }
        builder.body(body).send().await.map_err(map_error)?;
        Ok(())
    }

    /// Streaming download to a local file. Returns bytes written.
    pub async fn get_to_file(&self, key: &str, path: &Path) -> Result<u64, AppError> {
        validate_object_key(key)?;
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                tokio::fs::create_dir_all(parent)
                    .await
                    .map_err(storage_error)?;
            }
        }
        let output = self
            .client
            .get_object()
            .bucket(self.bucket())
            .key(key)
            .send()
            .await
            .map_err(map_error)?;
        let mut reader = output.body.into_async_read();
        let mut file = tokio::fs::File::create(path).await.map_err(storage_error)?;
        let copied = tokio::io::copy(&mut reader, &mut file)
            .await
            .map_err(storage_error)?;
        use tokio::io::AsyncWriteExt;
        file.flush().await.map_err(storage_error)?;
        Ok(copied)
    }

    /// Inclusive byte range [start, end] fetch. Bounded by caller choice;
    /// intended for small probes and metadata-sized reads.
    pub async fn get_range(&self, key: &str, start: u64, end: u64) -> Result<Vec<u8>, AppError> {
        validate_object_key(key)?;
        if end < start {
            return Err(AppError::Validation(
                "range end must not be before range start".to_string(),
            ));
        }
        let output = self
            .client
            .get_object()
            .bucket(self.bucket())
            .key(key)
            .range(format!("bytes={start}-{end}"))
            .send()
            .await
            .map_err(map_error)?;
        let collected = output.body.collect().await.map_err(storage_error)?;
        Ok(collected.into_bytes().to_vec())
    }

    pub async fn presigned_get_url(&self, key: &str) -> Result<String, AppError> {
        self.presigned_get_url_with(key, None, None).await
    }

    pub async fn presigned_get_url_with(
        &self,
        key: &str,
        response_content_type: Option<&str>,
        response_content_disposition: Option<&str>,
    ) -> Result<String, AppError> {
        validate_object_key(key)?;
        let mut builder = self.client.get_object().bucket(self.bucket()).key(key);
        if let Some(content_type) = response_content_type {
            builder = builder.response_content_type(content_type.to_string());
        }
        if let Some(disposition) = response_content_disposition {
            builder = builder.response_content_disposition(disposition.to_string());
        }
        let presigned = builder
            .presigned(self.presign_config(self.config.presign_get_ttl())?)
            .await
            .map_err(map_error)?;
        Ok(presigned.uri().to_string())
    }

    pub async fn presigned_head_url(&self, key: &str) -> Result<String, AppError> {
        validate_object_key(key)?;
        let presigned = self
            .client
            .head_object()
            .bucket(self.bucket())
            .key(key)
            .presigned(self.presign_config(self.config.presign_get_ttl())?)
            .await
            .map_err(map_error)?;
        Ok(presigned.uri().to_string())
    }

    pub async fn presigned_put_url(
        &self,
        key: &str,
        content_type: &str,
    ) -> Result<String, AppError> {
        validate_object_key(key)?;
        let mut builder = self.client.put_object().bucket(self.bucket()).key(key);
        if !content_type.trim().is_empty() {
            builder = builder.content_type(content_type.to_string());
        }
        let presigned = builder
            .presigned(self.presign_config(self.config.presign_put_ttl())?)
            .await
            .map_err(map_error)?;
        Ok(presigned.uri().to_string())
    }
}

impl ObjectStorage for S3ObjectStorage {
    async fn head(&self, key: &str) -> Result<ObjectMetadata, AppError> {
        validate_object_key(key)?;
        let output = self
            .client
            .head_object()
            .bucket(self.bucket())
            .key(key)
            .send()
            .await
            .map_err(map_error)?;
        Ok(ObjectMetadata {
            content_length: output.content_length.and_then(|v| u64::try_from(v).ok()),
            content_type: output.content_type,
        })
    }

    async fn exists(&self, key: &str) -> Result<bool, AppError> {
        match self.head(key).await {
            Ok(_) => Ok(true),
            Err(AppError::NotFound) => Ok(false),
            Err(error) => Err(error),
        }
    }

    async fn put_object(
        &self,
        key: &str,
        content_type: &str,
        bytes: &[u8],
    ) -> Result<(), AppError> {
        validate_object_key(key)?;
        let mut builder = self
            .client
            .put_object()
            .bucket(self.bucket())
            .key(key)
            .body(ByteStream::from(bytes.to_vec()));
        if !content_type.trim().is_empty() {
            builder = builder.content_type(content_type);
        }
        builder.send().await.map_err(map_error)?;
        Ok(())
    }

    async fn delete(&self, key: &str) -> Result<(), AppError> {
        validate_object_key(key)?;
        self.client
            .delete_object()
            .bucket(self.bucket())
            .key(key)
            .send()
            .await
            .map_err(map_error)?;
        Ok(())
    }

    async fn temporary_get_url(&self, key: &str) -> Result<String, AppError> {
        self.presigned_get_url(key).await
    }
}

impl MultipartUploadStorage for S3ObjectStorage {
    async fn create_multipart_upload(
        &self,
        key: &str,
        content_type: &str,
    ) -> Result<String, AppError> {
        validate_object_key(key)?;
        let mut builder = self
            .client
            .create_multipart_upload()
            .bucket(self.bucket())
            .key(key);
        if !content_type.trim().is_empty() {
            builder = builder.content_type(content_type);
        }
        let output = builder.send().await.map_err(map_error)?;
        output
            .upload_id()
            .map(str::to_string)
            .ok_or_else(|| AppError::Storage("S3 multipart create omitted upload id".to_string()))
    }

    async fn presigned_upload_part_url(
        &self,
        key: &str,
        upload_id: &str,
        part_number: u32,
    ) -> Result<String, AppError> {
        validate_object_key(key)?;
        if upload_id.is_empty() || upload_id.chars().any(char::is_control) {
            return Err(AppError::Validation(
                "invalid multipart upload id".to_string(),
            ));
        }
        if !(1..=10_000).contains(&part_number) {
            return Err(AppError::Validation(
                "multipart part number must be between 1 and 10000".to_string(),
            ));
        }
        let presigned = self
            .client
            .upload_part()
            .bucket(self.bucket())
            .key(key)
            .upload_id(upload_id)
            .part_number(part_number as i32)
            .presigned(self.presign_config(self.config.presign_put_ttl())?)
            .await
            .map_err(map_error)?;
        Ok(presigned.uri().to_string())
    }

    async fn complete_multipart_upload(
        &self,
        key: &str,
        upload_id: &str,
        parts: &[MultipartPart],
    ) -> Result<MultipartObjectMetadata, AppError> {
        validate_object_key(key)?;
        if upload_id.is_empty() || upload_id.chars().any(char::is_control) {
            return Err(AppError::Validation(
                "invalid multipart upload id".to_string(),
            ));
        }
        if parts.is_empty() {
            return Err(AppError::Validation(
                "multipart completion requires at least one part".to_string(),
            ));
        }
        let completed_parts: Vec<CompletedPart> = parts
            .iter()
            .map(|part| {
                CompletedPart::builder()
                    .part_number(part.part_number as i32)
                    .e_tag(part.etag.clone())
                    .build()
            })
            .collect();
        let multipart_upload = CompletedMultipartUpload::builder()
            .set_parts(Some(completed_parts))
            .build();
        self.client
            .complete_multipart_upload()
            .bucket(self.bucket())
            .key(key)
            .upload_id(upload_id)
            .multipart_upload(multipart_upload)
            .send()
            .await
            .map_err(map_error)?;
        let metadata = self.head(key).await?;
        Ok(MultipartObjectMetadata {
            content_length: metadata.content_length.ok_or_else(|| {
                AppError::Storage("S3 multipart HEAD omitted content length".to_string())
            })?,
            content_type: metadata.content_type,
        })
    }

    async fn abort_multipart_upload(&self, key: &str, upload_id: &str) -> Result<(), AppError> {
        validate_object_key(key)?;
        if upload_id.is_empty() || upload_id.chars().any(char::is_control) {
            return Err(AppError::Validation(
                "invalid multipart upload id".to_string(),
            ));
        }
        match self
            .client
            .abort_multipart_upload()
            .bucket(self.bucket())
            .key(key)
            .upload_id(upload_id)
            .send()
            .await
        {
            Ok(_) => Ok(()),
            Err(error) => match map_error(error) {
                AppError::NotFound => Ok(()),
                other => Err(other),
            },
        }
    }
}

fn is_not_found<E>(error: &E) -> bool
where
    E: fmt::Display + fmt::Debug,
{
    let debug = format!("{error:?}");
    let display = error.to_string();
    debug.contains("NoSuchKey")
        || debug.contains("NotFound")
        || debug.contains("NoSuchUpload")
        || display.contains("404")
}

/// Maps SDK errors: 404 / NoSuchKey / NotFound (and NoSuchUpload) become
/// AppError::NotFound; everything else becomes a Storage error carrying the
/// SDK display message (never credentials or presigned URLs).
fn map_error<E>(error: E) -> AppError
where
    E: fmt::Display + fmt::Debug,
{
    if is_not_found(&error) {
        AppError::NotFound
    } else {
        AppError::Storage(error.to_string())
    }
}

fn storage_error(error: impl fmt::Display) -> AppError {
    AppError::Storage(error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::object_storage::AudioCodec;

    fn test_config() -> S3Config {
        S3Config {
            endpoint: "https://s3.example.test".to_string(),
            region: "us-east-1".to_string(),
            bucket: "test-bucket".to_string(),
            prefix: Some("prefix".to_string()),
            access_key_id: "AKIAEXAMPLE".to_string(),
            secret_access_key: "secret-example".to_string(),
            presign_get_ttl_seconds: 300,
            presign_put_ttl_seconds: 600,
        }
    }

    // The SDK default HTTPS connector panics in debug builds when the
    // process cannot load any native root certificates (observed in
    // sandboxed test runners). Construction runs on a task so such an
    // environment limitation skips client tests instead of failing them;
    // presigning itself needs no network and runs wherever roots load.
    async fn test_storage() -> Option<S3ObjectStorage> {
        let config = test_config();
        match tokio::spawn(async move { S3ObjectStorage::new(&config).await }).await {
            Ok(Ok(storage)) => Some(storage),
            Ok(Err(error)) => panic!("storage construction failed: {error}"),
            Err(join_error) => {
                eprintln!(
                    "skipping S3 client test: client construction unavailable in this environment ({join_error})"
                );
                None
            }
        }
    }

    #[test]
    fn config_debug_redacts_credentials() {
        let debug = format!("{:?}", test_config());
        assert!(!debug.contains("AKIAEXAMPLE"));
        assert!(!debug.contains("secret-example"));
        assert!(debug.contains("<redacted>"));
    }

    #[tokio::test]
    async fn debug_output_redacts_credentials() {
        let Some(storage) = test_storage().await else {
            return;
        };
        let debug = format!("{storage:?}");
        assert!(!debug.contains("AKIAEXAMPLE"));
        assert!(!debug.contains("secret-example"));
    }

    #[test]
    fn builds_full_keys_with_prefix_exactly_once() {
        let storage = test_config();
        assert_eq!(storage.bucket, "test-bucket");
        assert_eq!(
            storage
                .key(
                    ObjectKind::EncodedAudio {
                        codec: AudioCodec::Opus
                    },
                    "abc123",
                    "opus"
                )
                .unwrap(),
            "prefix/audio/encoded/opus/abc123.opus"
        );
        assert_eq!(
            storage.storage_key("audio/abc123.flac").unwrap(),
            "prefix/audio/abc123.flac"
        );
        assert!(storage.storage_key("../secret").is_err());
        assert!(
            storage
                .key(ObjectKind::OriginalAudio, "../bad", "mp3")
                .is_err()
        );
    }

    #[tokio::test]
    async fn presigned_get_url_has_path_style_prefix_and_signature() {
        let Some(storage) = test_storage().await else {
            return;
        };
        let key = storage
            .full_key(
                ObjectKind::EncodedAudio {
                    codec: AudioCodec::Opus,
                },
                "abc123",
                "opus",
            )
            .unwrap();
        let url = storage.presigned_get_url(&key).await.unwrap();
        assert!(
            url.starts_with(
                "https://s3.example.test/test-bucket/prefix/audio/encoded/opus/abc123.opus?"
            ),
            "unexpected presigned url prefix: {url}"
        );
        assert_eq!(url.matches("prefix/audio").count(), 1);
        assert!(url.contains("X-Amz-Algorithm=AWS4-HMAC-SHA256"));
        assert!(url.contains("X-Amz-Signature="));
        assert!(url.contains("X-Amz-Expires=300"));
        let trait_url = storage.temporary_get_url(&key).await.unwrap();
        // Presigned URLs are time-dependent: the second call can land in a
        // different clock second (or cross a signature date boundary), so do
        // not compare the complete query strings byte-for-byte.
        assert!(
            trait_url.starts_with(
                "https://s3.example.test/test-bucket/prefix/audio/encoded/opus/abc123.opus?"
            ),
            "unexpected trait presigned url prefix: {trait_url}"
        );
        assert_eq!(trait_url.matches("prefix/audio").count(), 1);
        assert!(trait_url.contains("X-Amz-Algorithm=AWS4-HMAC-SHA256"));
        assert!(trait_url.contains("X-Amz-Signature="));
        assert!(trait_url.contains("X-Amz-Expires=300"));
    }

    #[tokio::test]
    async fn presigned_get_url_with_response_overrides() {
        let Some(storage) = test_storage().await else {
            return;
        };
        let key = storage.storage_key("audio/abc123.flac").unwrap();
        let url = storage
            .presigned_get_url_with(&key, Some("audio/ogg"), Some("attachment"))
            .await
            .unwrap();
        assert!(url.contains("response-content-type="), "{url}");
        assert!(url.contains("audio"), "{url}");
        assert!(
            url.contains("response-content-disposition=attachment"),
            "{url}"
        );
        assert!(url.contains("X-Amz-Signature="));
    }

    #[tokio::test]
    async fn presigned_head_and_put_urls() {
        let Some(storage) = test_storage().await else {
            return;
        };
        let key = storage.storage_key("audio/abc123.flac").unwrap();
        let head_url = storage.presigned_head_url(&key).await.unwrap();
        assert!(head_url.contains("X-Amz-Signature="));
        assert!(head_url.contains("X-Amz-Expires=300"));
        let put_url = storage.presigned_put_url(&key, "audio/flac").await.unwrap();
        assert!(put_url.contains("X-Amz-Signature="));
        assert!(put_url.contains("X-Amz-Expires=600"));
        assert!(
            put_url.starts_with("https://s3.example.test/test-bucket/prefix/audio/abc123.flac?")
        );
    }

    #[tokio::test]
    async fn presigned_upload_part_url_is_async_and_signed() {
        let Some(storage) = test_storage().await else {
            return;
        };
        let key = storage.storage_key("audio/abc123.flac").unwrap();
        let url = storage
            .presigned_upload_part_url(&key, "upload-123", 1)
            .await
            .unwrap();
        assert!(url.contains("partNumber=1"), "{url}");
        assert!(url.contains("uploadId=upload-123"), "{url}");
        assert!(url.contains("X-Amz-Expires=600"), "{url}");
        assert!(url.contains("X-Amz-Signature="), "{url}");
        assert!(
            storage
                .presigned_upload_part_url(&key, "upload-123", 0)
                .await
                .is_err()
        );
    }
}
