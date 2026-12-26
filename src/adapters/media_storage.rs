//! Abstracts the Native Local filesystem and Native Server S3/Wasabi backends
//! behind the shared object-storage ports.

use std::path::Path;

use crate::{
    adapters::{native_object_storage::NativeObjectStorage, s3_object_storage::S3ObjectStorage},
    application::error::AppError,
    ports::object_storage::{
        MultipartObjectMetadata, MultipartPart, MultipartUploadStorage, ObjectKind, ObjectMetadata,
        ObjectStorage, object_key, validate_object_key,
    },
    server_config::S3Config,
};

#[derive(Clone)]
pub enum MediaStorage {
    Local(NativeObjectStorage),
    S3(S3ObjectStorage),
}

impl std::fmt::Debug for MediaStorage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Local(_) => f.write_str("MediaStorage::Local"),
            Self::S3(storage) => f.debug_tuple("MediaStorage::S3").field(storage).finish(),
        }
    }
}

impl MediaStorage {
    pub fn is_s3(&self) -> bool {
        matches!(self, Self::S3(_))
    }

    pub fn is_local(&self) -> bool {
        matches!(self, Self::Local(_))
    }

    pub fn s3_config(&self) -> Option<&S3Config> {
        match self {
            Self::S3(storage) => Some(storage.config()),
            Self::Local(_) => None,
        }
    }

    /// Full storage key (including any configured S3 prefix) for a media object.
    pub fn full_key(
        &self,
        kind: ObjectKind,
        object_id: &str,
        extension: &str,
    ) -> Result<String, AppError> {
        match self {
            Self::Local(_) => object_key(None, kind, object_id, extension),
            Self::S3(storage) => storage.full_key(kind, object_id, extension),
        }
    }

    /// Prefix a logical media key for storage. For Local, validates and returns
    /// the key unchanged.
    pub fn storage_key(&self, logical_key: &str) -> Result<String, AppError> {
        match self {
            Self::Local(_) => {
                validate_object_key(logical_key)?;
                Ok(logical_key.to_string())
            }
            Self::S3(storage) => storage.storage_key(logical_key),
        }
    }

    pub fn presign_get_ttl_seconds(&self) -> Option<u64> {
        self.s3_config()
            .map(|config| config.presign_get_ttl_seconds)
    }

    pub async fn presigned_get_url_with(
        &self,
        key: &str,
        content_type: Option<&str>,
        disposition: Option<&str>,
    ) -> Result<Option<String>, AppError> {
        match self {
            Self::Local(_) => Ok(None),
            Self::S3(storage) => storage
                .presigned_get_url_with(key, content_type, disposition)
                .await
                .map(Some),
        }
    }

    pub async fn presigned_head_url(&self, key: &str) -> Result<Option<String>, AppError> {
        match self {
            Self::Local(_) => Ok(None),
            Self::S3(storage) => storage.presigned_head_url(key).await.map(Some),
        }
    }

    pub async fn presigned_put_url(
        &self,
        key: &str,
        content_type: &str,
    ) -> Result<Option<String>, AppError> {
        match self {
            Self::Local(_) => Ok(None),
            Self::S3(storage) => storage.presigned_put_url(key, content_type).await.map(Some),
        }
    }

    /// Stream a local file into storage. Used by the Server direct-upload
    /// endpoints for small audio files and cover images; large media uses
    /// browser-to-Wasabi presigned multipart uploads and never passes through
    /// the VPS.
    pub async fn put_file(
        &self,
        key: &str,
        content_type: &str,
        source: &Path,
    ) -> Result<(), AppError> {
        match self {
            Self::Local(_) => {
                validate_object_key(key)?;
                Err(AppError::Internal(
                    "local media writes are handled by the existing local pipeline".to_string(),
                ))
            }
            Self::S3(storage) => storage.put_file(key, content_type, source).await,
        }
    }

    pub async fn get_to_file(&self, key: &str, destination: &Path) -> Result<u64, AppError> {
        match self {
            Self::Local(_) => Err(AppError::Internal(
                "local media reads are served from disk".to_string(),
            )),
            Self::S3(storage) => storage.get_to_file(key, destination).await,
        }
    }
}

impl ObjectStorage for MediaStorage {
    async fn head(&self, key: &str) -> Result<ObjectMetadata, AppError> {
        match self {
            Self::Local(storage) => storage.head(key).await,
            Self::S3(storage) => storage.head(key).await,
        }
    }

    async fn exists(&self, key: &str) -> Result<bool, AppError> {
        match self {
            Self::Local(storage) => storage.exists(key).await,
            Self::S3(storage) => storage.exists(key).await,
        }
    }

    async fn put_object(
        &self,
        key: &str,
        content_type: &str,
        bytes: &[u8],
    ) -> Result<(), AppError> {
        match self {
            Self::Local(storage) => storage.put_object(key, content_type, bytes).await,
            Self::S3(storage) => storage.put_object(key, content_type, bytes).await,
        }
    }

    async fn delete(&self, key: &str) -> Result<(), AppError> {
        match self {
            Self::Local(storage) => storage.delete(key).await,
            Self::S3(storage) => storage.delete(key).await,
        }
    }

    async fn temporary_get_url(&self, key: &str) -> Result<String, AppError> {
        match self {
            Self::Local(storage) => storage.temporary_get_url(key).await,
            Self::S3(storage) => storage.temporary_get_url(key).await,
        }
    }
}

impl MultipartUploadStorage for MediaStorage {
    async fn create_multipart_upload(
        &self,
        key: &str,
        content_type: &str,
    ) -> Result<String, AppError> {
        match self {
            Self::Local(_) => Err(AppError::Validation(
                "presigned multipart uploads require S3/Wasabi storage".to_string(),
            )),
            Self::S3(storage) => storage.create_multipart_upload(key, content_type).await,
        }
    }

    async fn presigned_upload_part_url(
        &self,
        key: &str,
        upload_id: &str,
        part_number: u32,
    ) -> Result<String, AppError> {
        match self {
            Self::Local(_) => Err(AppError::Validation(
                "presigned multipart uploads require S3/Wasabi storage".to_string(),
            )),
            Self::S3(storage) => {
                storage
                    .presigned_upload_part_url(key, upload_id, part_number)
                    .await
            }
        }
    }

    async fn complete_multipart_upload(
        &self,
        key: &str,
        upload_id: &str,
        parts: &[MultipartPart],
    ) -> Result<MultipartObjectMetadata, AppError> {
        match self {
            Self::Local(_) => Err(AppError::Validation(
                "presigned multipart uploads require S3/Wasabi storage".to_string(),
            )),
            Self::S3(storage) => {
                storage
                    .complete_multipart_upload(key, upload_id, parts)
                    .await
            }
        }
    }

    async fn abort_multipart_upload(&self, key: &str, upload_id: &str) -> Result<(), AppError> {
        match self {
            Self::Local(_) => Err(AppError::Validation(
                "presigned multipart uploads require S3/Wasabi storage".to_string(),
            )),
            Self::S3(storage) => storage.abort_multipart_upload(key, upload_id).await,
        }
    }
}
