//! Connection information for browser-direct, user-authenticated narou.rs reads.
use serde::Serialize;
use std::collections::HashMap;

pub const KEY_URL: &str = "narou.url";
pub const KEY_TAGS: &str = "narou.tags";
pub const KEY_FAVORITES: &str = "narou.use_favorites";
pub const KEY_BROWSER_EPUB: &str = "narou.browser_epub";
pub const READ_API_PATH: &str = "/api/read/v1";

pub struct Config {
    pub url: String,
    pub tags: Vec<String>,
    pub use_favorites: bool,
    pub browser_epub: bool,
}

impl Config {
    pub fn from_settings(settings: &HashMap<String, String>) -> Result<Self, String> {
        Ok(Self {
            url: settings
                .get(KEY_URL)
                .map(|value| value.trim().trim_end_matches('/'))
                .unwrap_or("")
                .to_owned(),
            tags: parse_tags(settings.get(KEY_TAGS).map(String::as_str).unwrap_or("[]"))?,
            use_favorites: settings
                .get(KEY_FAVORITES)
                .map(String::as_str)
                .unwrap_or("true")
                == "true",
            browser_epub: settings
                .get(KEY_BROWSER_EPUB)
                .map(String::as_str)
                .unwrap_or("false")
                == "true",
        })
    }

    pub fn into_connection(self) -> Connection {
        let configured = !self.url.is_empty();
        let api_base = if configured {
            format!("{}{READ_API_PATH}", self.url)
        } else {
            String::new()
        };
        Connection {
            configured,
            source: self.url,
            api_base,
            tags: self.tags,
            use_favorites: self.use_favorites,
            browser_epub: self.browser_epub,
        }
    }
}

#[derive(Serialize)]
pub struct Connection {
    pub configured: bool,
    pub source: String,
    pub api_base: String,
    pub tags: Vec<String>,
    pub use_favorites: bool,
    pub browser_epub: bool,
}

#[cfg(test)]
mod tests {
    use super::{Config, KEY_BROWSER_EPUB};
    use std::collections::HashMap;

    #[test]
    fn browser_epub_defaults_off_and_is_exposed_on_connection() {
        let config = Config::from_settings(&HashMap::new()).unwrap();
        assert!(!config.browser_epub);
        let connection = config.into_connection();
        assert!(!connection.browser_epub);
        let settings = HashMap::from([(KEY_BROWSER_EPUB.to_string(), "true".to_string())]);
        let connection = Config::from_settings(&settings).unwrap().into_connection();
        assert!(connection.browser_epub);
    }
}

pub fn parse_tags(value: &str) -> Result<Vec<String>, String> {
    let mut tags: Vec<String> = serde_json::from_str(value)
        .map_err(|_| "narou.tags はタグ名の JSON 配列で指定してください".to_string())?;
    for tag in &mut tags {
        let trimmed = tag.trim();
        if trimmed.is_empty() || tag.chars().any(char::is_control) {
            return Err("空のタグ名や制御文字は指定できません".into());
        }
        if trimmed.len() != tag.len() {
            *tag = trimmed.to_owned();
        }
    }
    Ok(tags)
}
