use std::{borrow::Cow, collections::HashMap};

use async_trait::async_trait;
use deadpool_diesel::postgres::{Manager, Pool};
use diesel::prelude::*;
use hdrop_shared::{
    metrics::{names, UpdateMetrics},
    requests::FolderMember,
    responses,
};
use jiff::Timestamp;
use jiff_diesel::ToDiesel;
use uuid::Uuid;

use crate::{
    error::{Error, Result},
    models::{File, InsertFile},
    schema::files::dsl as files_table,
    utils::{TokenGenerator, UPDATE_TOKEN_LENGTH},
};

pub struct Database {
    pool: Pool,
    generator: TokenGenerator,
}

impl Database {
    /// Initialize the database from environment variables.
    pub fn try_from_env() -> Result<Database> {
        Self::connect(hdrop_shared::env::database_url()?)
    }

    /// Initialize the database from a connection URL.
    pub fn connect(database_url: impl Into<String>) -> Result<Database> {
        let manager = Manager::new(database_url, deadpool_diesel::Runtime::Tokio1);
        let pool = Pool::builder(manager).max_size(8).build()?;
        let generator = TokenGenerator::default();
        Ok(Database { pool, generator })
    }

    pub async fn insert_file(&self, file: InsertFile) -> Result<File> {
        let r = Ok(self
            .pool
            .get()
            .await?
            .interact(|conn| {
                diesel::insert_into(files_table::files)
                    .values(file)
                    .get_result::<File>(conn)
            })
            .await??);
        // Action-based update of metrics
        self.update_metrics().await;
        r
    }

    /// Insert a folder manifest and attach its members in one transaction.
    ///
    /// Each member must still be live, must be owned by the uploader (matching update token)
    /// and must neither belong to nor be a folder. Members take over the folder's expiry.
    pub async fn insert_folder(
        &self,
        file: InsertFile,
        members: Vec<FolderMember>,
    ) -> Result<File> {
        let r = self
            .pool
            .get()
            .await?
            .interact(move |conn| {
                conn.transaction::<File, Error, _>(|conn| {
                    let member_count = members.len();
                    let update_tokens: HashMap<String, String> = members
                        .into_iter()
                        .map(|member| (member.access_token, member.update_token))
                        .collect();
                    if update_tokens.len() != member_count {
                        return Err(Error::InvalidMember);
                    }
                    let rows: Vec<File> = files_table::files
                        .filter(files_table::accessToken.eq_any(update_tokens.keys()))
                        .for_update()
                        .load(conn)?;

                    // Reject unknown members and foreign update tokens before revealing their state.
                    if rows.len() != update_tokens.len()
                        || rows.iter().any(|row| {
                            update_tokens.get(&row.accessToken) != Some(&row.updateToken)
                        })
                    {
                        return Err(Error::UnauthorizedMember);
                    }

                    let uuids: Vec<Uuid> = rows.iter().map(|row| row.uuid).collect();
                    let now = Timestamp::now();
                    let has_members: bool = diesel::select(diesel::dsl::exists(
                        files_table::files.filter(files_table::parentUuid.eq_any(&uuids)),
                    ))
                    .get_result(conn)?;
                    if has_members
                        || rows
                            .iter()
                            .any(|row| row.parentUuid.is_some() || row.expiresAt <= now)
                    {
                        return Err(Error::InvalidMember);
                    }

                    let folder: File = diesel::insert_into(files_table::files)
                        .values(file)
                        .get_result(conn)?;
                    diesel::update(files_table::files.filter(files_table::uuid.eq_any(&uuids)))
                        .set((
                            files_table::parentUuid.eq(folder.uuid),
                            files_table::expiresAt.eq(folder.expiresAt.to_diesel()),
                        ))
                        .execute(conn)?;
                    Ok(folder)
                })
            })
            .await??;
        // Action-based update of metrics
        self.update_metrics().await;
        Ok(r)
    }

    /// UUIDs of the files that belong to the given folder.
    pub async fn get_member_uuids(&self, uuid: Uuid) -> Result<Vec<Uuid>> {
        Ok(self
            .pool
            .get()
            .await?
            .interact(move |conn| {
                files_table::files
                    .filter(files_table::parentUuid.eq(uuid))
                    .select(files_table::uuid)
                    .load::<Uuid>(conn)
            })
            .await??)
    }

    pub async fn update_file(&self, file: File) -> Result<()> {
        Ok(self
            .pool
            .get()
            .await?
            .interact(|conn| {
                diesel::update(files_table::files.filter(files_table::uuid.eq(file.uuid)))
                    .set(file)
                    .execute(conn)
                    .map(|_| ())
            })
            .await??)
    }

    pub async fn get_file_rows(&self) -> Result<i64> {
        Ok(self
            .pool
            .get()
            .await?
            .interact(|conn| files_table::files.count().get_result(conn))
            .await??)
    }

    pub async fn update_data_url<'a>(
        &self,
        uuid: Uuid,
        file_url: Option<impl Into<Cow<'a, str>>>,
    ) -> Result<()> {
        let file_url: Option<String> = file_url.map(|inner| inner.into().into_owned());
        Ok(self
            .pool
            .get()
            .await?
            .interact(move |conn| {
                diesel::update(files_table::files.filter(files_table::uuid.eq(uuid)))
                    .set(files_table::dataUrl.eq(file_url))
                    .execute(conn)
                    .map(|_| ())
            })
            .await??)
    }

    /// Update the expiry of a file and, if it is a folder, of all its members.
    pub async fn update_file_expiry(&self, file: File) -> Result<()> {
        Ok(self
            .pool
            .get()
            .await?
            .interact(move |conn| {
                diesel::update(
                    files_table::files.filter(
                        files_table::uuid
                            .eq(file.uuid)
                            .or(files_table::parentUuid.eq(file.uuid)),
                    ),
                )
                .set(files_table::expiresAt.eq(file.expiresAt.to_diesel()))
                .execute(conn)
                .map(|_| ())
            })
            .await??)
    }

    pub async fn get_file_by_uuid(&self, uuid: Uuid) -> Result<File> {
        Ok(self
            .pool
            .get()
            .await?
            .interact(move |conn| {
                files_table::files
                    .filter(files_table::uuid.eq(uuid))
                    .first(conn)
            })
            .await??)
    }

    pub async fn get_file_by_access_token<'a>(
        &self,
        access_token: impl Into<Cow<'a, str>>,
    ) -> Result<File> {
        let access_token = access_token.into().into_owned();
        Ok(self
            .pool
            .get()
            .await?
            .interact(move |conn| {
                files_table::files
                    .filter(files_table::accessToken.eq(access_token))
                    .first(conn)
            })
            .await??)
    }

    pub async fn get_verification_data<'a>(
        &self,
        access_token: impl Into<Cow<'a, str>>,
    ) -> Result<responses::VerifyChallengeData> {
        let file = self.get_file_by_access_token(access_token).await?;
        Ok(responses::VerifyChallengeData {
            challenge_hash: Some(file.challengeHash),
            file_name_data: file.fileNameData,
        })
    }

    pub async fn get_file_metadata<'a>(
        &self,
        access_token: impl Into<Cow<'a, str>>,
    ) -> Result<responses::FileMetaData> {
        let file = self.get_file_by_access_token(access_token).await?;
        Ok(responses::FileMetaData {
            file_url: file.dataUrl,
        })
    }

    /// Expired files and folders. Folder members are flushed together with their folder.
    pub async fn get_files_to_flush(&self) -> Result<Vec<Uuid>> {
        Ok(self
            .pool
            .get()
            .await?
            .interact(move |conn| {
                files_table::files
                    .filter(files_table::expiresAt.lt(Timestamp::now().to_diesel()))
                    .filter(files_table::parentUuid.is_null())
                    .select(files_table::uuid)
                    .load::<Uuid>(conn)
            })
            .await??)
    }

    pub async fn get_challenge<'a>(
        &self,
        access_token: impl Into<Cow<'a, str>>,
    ) -> Result<responses::GetChallengeData> {
        let file = self.get_file_by_access_token(access_token).await?;

        Ok(responses::GetChallengeData {
            salt: file.salt,
            iv: file.iv,
            challenge: file.challengeData,
        })
    }

    pub async fn delete_file(&self, file: File) -> Result<File> {
        let r = Ok(self
            .pool
            .get()
            .await?
            .interact(move |conn| {
                diesel::delete(files_table::files.filter(files_table::uuid.eq(&file.uuid)))
                    .get_result(conn)
            })
            .await??);
        // Action-based update of metrics
        self.update_metrics().await;
        r
    }

    pub async fn delete_file_by_uuid(&self, uuid: Uuid) -> Result<()> {
        Ok(self
            .pool
            .get()
            .await?
            .interact(move |conn| {
                diesel::delete(files_table::files.filter(files_table::uuid.eq(uuid)))
                    .execute(conn)
                    .map(|_| ())
            })
            .await??)
    }

    pub async fn check_access_token_collission<'a>(
        &self,
        access_token: impl Into<Cow<'a, str>>,
    ) -> Result<bool> {
        let access_token = access_token.into().into_owned();
        Ok(self
            .pool
            .get()
            .await?
            .interact(|conn| {
                files_table::files
                    .filter(files_table::accessToken.eq(access_token))
                    .first::<File>(conn)
                    .is_ok()
            })
            .await?)
    }
    /// Generates access token with min length.
    /// Retriess generation when collissions happen (10 times), after that it increases the generated length by 1.
    pub async fn generate_access_token(&self) -> Result<String> {
        let mut target_length = self.generator.get_access_token_min_length();
        let mut access_token = TokenGenerator::generate_token(target_length);
        let mut collisions = 0;

        while self.check_access_token_collission(&access_token).await? {
            collisions += 1;

            if collisions > 10 {
                target_length += 1;
                // From now on, only two repeat attempts before increasing the length again
                collisions = 8;
            }
            access_token = TokenGenerator::generate_token(target_length);
        }

        Ok(access_token)
    }

    pub fn generate_update_token() -> String {
        TokenGenerator::generate_token(UPDATE_TOKEN_LENGTH)
    }
}

#[async_trait]
impl UpdateMetrics for Database {
    /// Monitor the database file count.
    async fn update_metrics(&self) {
        // Determine the number of files currently stored according to the database.
        let file_count = self.get_file_rows().await.unwrap_or(0);

        // Update file count gauge
        metrics::gauge!(names::storage::DATABASE_FILE_COUNT).set(file_count as f64);
    }
}
