//! API tests against PostgreSQL.
//!
//! `DATABASE_URL` must point at a server where the tests may recreate the `hdrop_test` database:
//! `cargo test -p hdrop-server -- --include-ignored`

use std::{
    collections::HashMap,
    path::Path,
    result::Result as StdResult,
    sync::{Arc, OnceLock},
};

use async_trait::async_trait;
use axum::{
    body::{to_bytes, Body},
    http::{header, Request, StatusCode},
    Router,
};
use bincache::{CacheBuilder, MemoryStrategy};
use diesel::{connection::SimpleConnection, Connection, PgConnection};
use hdrop_db::{Database, File};
use hdrop_shared::metrics::UpdateMetrics;
use jiff::SignedDuration;
use serde_json::{json, Value};
use tokio::sync::mpsc::{channel, Receiver};
use tower::ServiceExt;
use uuid::Uuid;

use super::{app_state::AppState, cache::CacheVariant, hdrop_server::api_routes};
use crate::{
    background_workers::{
        expiration_worker::ExpirationWorker,
        storage_synchronizer::{ProviderSyncEntry, StorageSynchronizer},
    },
    core::{Fetchtype, StorageProvider},
    error::Error,
    Result,
};

const BOUNDARY: &str = "hdrop-test-boundary";

/// Recreate the test database once per test run and apply all migrations.
fn test_database_url() -> &'static str {
    static URL: OnceLock<String> = OnceLock::new();
    URL.get_or_init(|| {
        let server_url = std::env::var("DATABASE_URL").expect("DATABASE_URL is required");
        let (server, _) = server_url
            .rsplit_once('/')
            .expect("DATABASE_URL must name a database");
        let url = format!("{server}/hdrop_test");

        let mut conn = PgConnection::establish(&server_url).unwrap();
        // Each statement runs on its own, as neither may run inside a transaction.
        conn.batch_execute("DROP DATABASE IF EXISTS hdrop_test WITH (FORCE)")
            .unwrap();
        conn.batch_execute("CREATE DATABASE hdrop_test").unwrap();

        let mut conn = PgConnection::establish(&url).unwrap();
        let migrations = Path::new(env!("CARGO_MANIFEST_DIR")).join("../hdrop-db/migrations");
        let mut migrations: Vec<_> = std::fs::read_dir(migrations)
            .unwrap()
            .map(|entry| entry.unwrap().path().join("up.sql"))
            .filter(|path| path.exists())
            .collect();
        migrations.sort();
        for migration in migrations {
            conn.batch_execute(&std::fs::read_to_string(migration).unwrap())
                .unwrap();
        }
        url
    })
}

/// Storage provider that keeps objects in memory, so tests can observe deletions.
#[derive(Default)]
struct MemoryProvider(HashMap<String, Vec<u8>>);

#[async_trait]
impl UpdateMetrics for MemoryProvider {}

#[async_trait]
impl StorageProvider for MemoryProvider {
    async fn store_file(&mut self, ident: String, content: &[u8]) -> Result<Option<String>> {
        self.0.insert(ident, content.to_vec());
        Ok(None)
    }

    async fn delete_file(&mut self, ident: String) -> Result<()> {
        self.0.remove(&ident);
        Ok(())
    }

    async fn get_file(&self, ident: String) -> Result<Fetchtype> {
        self.0
            .get(&ident)
            .cloned()
            .map(Fetchtype::FileData)
            .ok_or(Error::InvalidFile)
    }

    async fn file_exists(&self, ident: String) -> Result<bool> {
        Ok(self.0.contains_key(&ident))
    }
}

/// Tokens the browser keeps after an upload.
struct Upload {
    access_token: String,
    update_token: String,
    challenge_hash: String,
}

impl Upload {
    fn member(&self) -> Value {
        json!({ "access_token": self.access_token, "update_token": self.update_token })
    }
}

struct Api {
    router: Router,
    state: Arc<AppState>,
    sync_rx: Receiver<ProviderSyncEntry>,
}

impl Api {
    async fn new() -> Self {
        let (sync_tx, sync_rx) = channel(64);
        let cache = CacheVariant::Memory(
            CacheBuilder
                .with_strategy(MemoryStrategy::new(None, None))
                .build()
                .await
                .unwrap(),
        );
        let database = Database::connect(test_database_url()).unwrap();
        let state = Arc::new(AppState::from_parts(
            Box::new(MemoryProvider::default()),
            database,
            cache,
            sync_tx,
        ));
        Self {
            router: api_routes(state.clone(), 1 << 20),
            state,
            sync_rx,
        }
    }

    async fn send(&self, request: Request<Body>) -> (StatusCode, Vec<u8>) {
        let response = self.router.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, body.to_vec())
    }

    /// Upload ciphertext with the browser's fields plus any folder fields.
    async fn upload(
        &mut self,
        data: &[u8],
        extra: &[(&str, String)],
    ) -> StdResult<Upload, StatusCode> {
        let challenge_hash = Uuid::new_v4().simple().to_string();
        let fields = [
            ("iv", "aXY=".to_string()),
            ("salt", "c2FsdA==".to_string()),
            ("file_name_data", "bmFtZQ==".to_string()),
            ("challenge_data", "Y2hhbGxlbmdl".to_string()),
            ("challenge_hash", challenge_hash.clone()),
        ];
        let mut body = Vec::new();
        for (name, value) in fields.iter().chain(extra) {
            body.extend(
                format!("--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n")
                    .as_bytes(),
            );
        }
        body.extend(
            format!(
                "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"file_data\"; filename=\"blob\"\r\n\
                 Content-Type: application/octet-stream\r\n\r\n"
            )
            .as_bytes(),
        );
        body.extend(data);
        body.extend(format!("\r\n--{BOUNDARY}--\r\n").as_bytes());

        let request = Request::post("/v1/files")
            .header(
                header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={BOUNDARY}"),
            )
            .body(Body::from(body))
            .unwrap();
        let (status, body) = self.send(request).await;
        if status != StatusCode::OK {
            return Err(status);
        }

        // Store uploads like the background storage synchronizer does.
        while let Ok(entry) = self.sync_rx.try_recv() {
            StorageSynchronizer::synchronize(entry).await;
        }

        let body: Value = serde_json::from_slice(&body).unwrap();
        Ok(Upload {
            access_token: body["access_token"].as_str().unwrap().to_string(),
            update_token: body["update_token"].as_str().unwrap().to_string(),
            challenge_hash,
        })
    }

    async fn upload_pending(&mut self, data: &[u8]) -> Upload {
        self.upload(data, &[("pending", "true".to_string())])
            .await
            .unwrap()
    }

    async fn upload_folder(&mut self, members: &[&Upload]) -> StdResult<Upload, StatusCode> {
        let members: Vec<Value> = members.iter().map(|member| member.member()).collect();
        self.upload(b"manifest", &[("members", json!(members).to_string())])
            .await
    }

    async fn download(&self, access_token: &str, challenge_hash: &str) -> (StatusCode, Vec<u8>) {
        let request = Request::get(format!("/v1/files/{access_token}"))
            .header(header::AUTHORIZATION, format!("Bearer {challenge_hash}"))
            .body(Body::empty())
            .unwrap();
        self.send(request).await
    }

    async fn delete(&self, access_token: &str, update_token: &str) -> StatusCode {
        let request = Request::delete(format!(
            "/v1/files/{access_token}?update_token={update_token}"
        ))
        .body(Body::empty())
        .unwrap();
        self.send(request).await.0
    }

    async fn set_expiry(&self, access_token: &str, update_token: &str, seconds: i64) -> StatusCode {
        let request = Request::post(format!(
            "/v1/files/{access_token}/expiry?update_token={update_token}"
        ))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "expiry": seconds }).to_string()))
        .unwrap();
        self.send(request).await.0
    }

    async fn file(&self, access_token: &str) -> Option<File> {
        self.state
            .database
            .get_file_by_access_token(access_token)
            .await
            .ok()
    }

    /// Whether any storage still holds the object.
    async fn stored(&self, uuid: Uuid) -> bool {
        self.state.cache.read().await.exists(uuid)
            || self
                .state
                .provider
                .read()
                .await
                .file_exists(uuid.to_string())
                .await
                .unwrap()
    }

    /// Assert that neither the database nor storage still knows the upload.
    async fn assert_gone(&self, upload: &Upload, uuid: Uuid) {
        assert!(self.file(&upload.access_token).await.is_none());
        assert!(!self.stored(uuid).await);
    }

    async fn sweep(&self) {
        ExpirationWorker::new(
            self.state.provider.clone(),
            self.state.database.clone(),
            self.state.cache.clone(),
        )
        .sweep()
        .await;
    }
}

#[tokio::test]
#[ignore = "requires PostgreSQL via DATABASE_URL"]
async fn single_file_uploads_are_unchanged() {
    let mut api = Api::new().await;
    let upload = api.upload(b"ciphertext", &[]).await.unwrap();
    let file = api.file(&upload.access_token).await.unwrap();
    assert_eq!(file.parentUuid, None);
    assert_eq!(
        file.expiresAt.duration_since(file.createdAt),
        SignedDuration::from_hours(24)
    );

    assert_eq!(
        api.download(&upload.access_token, "wrong").await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        api.download(&upload.access_token, &upload.challenge_hash)
            .await,
        (StatusCode::OK, b"ciphertext".to_vec())
    );
    assert_eq!(
        api.set_expiry(&upload.access_token, &upload.update_token, 60)
            .await,
        StatusCode::OK
    );
    assert_eq!(
        api.delete(&upload.access_token, "wrong").await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        api.delete(&upload.access_token, &upload.update_token).await,
        StatusCode::OK
    );
    api.assert_gone(&upload, file.uuid).await;
}

#[tokio::test]
#[ignore = "requires PostgreSQL via DATABASE_URL"]
async fn folder_members_share_its_lifetime_and_download_on_demand() {
    let mut api = Api::new().await;
    let a = api.upload_pending(b"a").await;
    let b = api.upload_pending(b"b").await;
    let pending = api.file(&a.access_token).await.unwrap();
    assert_eq!(pending.parentUuid, None);
    assert_eq!(
        pending.expiresAt.duration_since(pending.createdAt),
        SignedDuration::from_hours(1)
    );

    let folder = api.upload_folder(&[&a, &b]).await.unwrap();
    let manifest = api.file(&folder.access_token).await.unwrap();
    assert_eq!(manifest.parentUuid, None);
    for member in [&a, &b] {
        let file = api.file(&member.access_token).await.unwrap();
        assert_eq!(file.parentUuid, Some(manifest.uuid));
        assert_eq!(file.expiresAt, manifest.expiresAt);
    }

    // The manifest download returns the manifest alone.
    assert_eq!(
        api.download(&folder.access_token, &folder.challenge_hash)
            .await,
        (StatusCode::OK, b"manifest".to_vec())
    );
    // Each member stays protected by its own challenge.
    assert_eq!(
        api.download(&a.access_token, &folder.challenge_hash)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        api.download(&a.access_token, &a.challenge_hash).await,
        (StatusCode::OK, b"a".to_vec())
    );
}

#[tokio::test]
#[ignore = "requires PostgreSQL via DATABASE_URL"]
async fn folder_expiry_and_deletion_cover_all_members() {
    let mut api = Api::new().await;
    let a = api.upload_pending(b"a").await;
    let b = api.upload_pending(b"b").await;
    let folder = api.upload_folder(&[&a, &b]).await.unwrap();

    assert_eq!(
        api.set_expiry(&folder.access_token, &folder.update_token, 600)
            .await,
        StatusCode::OK
    );
    let manifest = api.file(&folder.access_token).await.unwrap();
    assert_eq!(
        manifest.expiresAt,
        manifest.createdAt + SignedDuration::from_mins(10)
    );
    let mut members = Vec::new();
    for member in [&a, &b] {
        let file = api.file(&member.access_token).await.unwrap();
        assert_eq!(file.expiresAt, manifest.expiresAt);
        members.push((member, file.uuid));
    }

    // Members are managed through their folder only.
    assert_eq!(
        api.set_expiry(&a.access_token, &a.update_token, 60).await,
        StatusCode::CONFLICT
    );
    assert_eq!(
        api.delete(&a.access_token, &a.update_token).await,
        StatusCode::CONFLICT
    );
    assert_eq!(
        api.delete(&folder.access_token, &a.update_token).await,
        StatusCode::UNAUTHORIZED
    );

    assert_eq!(
        api.delete(&folder.access_token, &folder.update_token).await,
        StatusCode::OK
    );
    api.assert_gone(&folder, manifest.uuid).await;
    for (member, uuid) in members {
        api.assert_gone(member, uuid).await;
    }
}

#[tokio::test]
#[ignore = "requires PostgreSQL via DATABASE_URL"]
async fn expired_folders_are_swept_with_their_members() {
    let mut api = Api::new().await;
    let a = api.upload_pending(b"a").await;
    let folder = api.upload_folder(&[&a]).await.unwrap();
    let manifest = api.file(&folder.access_token).await.unwrap().uuid;
    let member = api.file(&a.access_token).await.unwrap().uuid;

    assert_eq!(
        api.set_expiry(&folder.access_token, &folder.update_token, -1)
            .await,
        StatusCode::OK
    );
    api.sweep().await;
    api.assert_gone(&folder, manifest).await;
    api.assert_gone(&a, member).await;
}

#[tokio::test]
#[ignore = "requires PostgreSQL via DATABASE_URL"]
async fn failed_folder_uploads_attach_nothing() {
    let mut api = Api::new().await;
    let a = api.upload_pending(b"a").await;
    let b = api.upload_pending(b"b").await;
    let forged = Upload {
        access_token: b.access_token.clone(),
        update_token: a.update_token.clone(),
        challenge_hash: String::new(),
    };
    let unknown = Upload {
        access_token: "0000000000000000".to_string(),
        update_token: a.update_token.clone(),
        challenge_hash: String::new(),
    };

    assert_eq!(
        api.upload_folder(&[&a, &forged]).await.err(),
        Some(StatusCode::UNAUTHORIZED)
    );
    assert_eq!(
        api.upload_folder(&[&a, &unknown]).await.err(),
        Some(StatusCode::UNAUTHORIZED)
    );
    assert_eq!(
        api.upload_folder(&[&a, &a]).await.err(),
        Some(StatusCode::BAD_REQUEST)
    );
    assert_eq!(
        api.upload(b"manifest", &[("members", "not json".to_string())])
            .await
            .err(),
        Some(StatusCode::BAD_REQUEST)
    );
    // Without the cap, unknown members would be rejected as unauthorized instead.
    let too_many: Vec<Value> = (0..1_001)
        .map(|i| json!({ "access_token": format!("{i:016x}"), "update_token": a.update_token }))
        .collect();
    assert_eq!(
        api.upload(b"manifest", &[("members", json!(too_many).to_string())])
            .await
            .err(),
        Some(StatusCode::BAD_REQUEST)
    );
    // Rejected manifests are neither stored nor do they claim their members.
    assert!(api.sync_rx.try_recv().is_err());
    for member in [&a, &b] {
        assert_eq!(
            api.file(&member.access_token).await.unwrap().parentUuid,
            None
        );
    }

    // Files belong to one folder at most, and folders do not nest.
    let folder = api.upload_folder(&[&a]).await.unwrap();
    assert_eq!(
        api.upload_folder(&[&a, &b]).await.err(),
        Some(StatusCode::BAD_REQUEST)
    );
    assert_eq!(
        api.upload_folder(&[&folder]).await.err(),
        Some(StatusCode::BAD_REQUEST)
    );

    // Abandoned uploads expire like any other file.
    let abandoned = api.file(&b.access_token).await.unwrap().uuid;
    assert_eq!(
        api.set_expiry(&b.access_token, &b.update_token, -1).await,
        StatusCode::OK
    );
    assert_eq!(
        api.upload_folder(&[&b]).await.err(),
        Some(StatusCode::BAD_REQUEST)
    );
    api.sweep().await;
    api.assert_gone(&b, abandoned).await;
    assert!(api.file(&folder.access_token).await.is_some());
}
