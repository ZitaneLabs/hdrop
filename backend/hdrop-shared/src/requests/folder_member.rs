use serde::Deserialize;

/// A previously uploaded file to add to a folder, proven to be owned by its update token.
#[derive(Debug, Deserialize, Clone)]
pub struct FolderMember {
    pub access_token: String,
    pub update_token: String,
}
