//! work.rs - the workspace beside the document. (Routes are added in later steps.)
use crate::http::{Request, Response};
use crate::server::Ctx;
use crate::store::Doc;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Default)]
pub struct Work {}

impl Work {
    pub fn root_of(&self, _doc: &str) -> Option<PathBuf> { None }
    pub fn kind_of(&self, _doc: &str) -> String { String::new() }
    pub fn context(&self, _ctx: &Arc<Ctx>, _doc: &Doc, _q: &Value) -> String { String::new() }
    pub fn summary(&self, _ctx: &Arc<Ctx>, _doc: &Doc) -> Value { Value::Null }
    pub fn shutdown(&self) {}
}

pub fn route(_ctx: &Arc<Ctx>, _req: &Request, _segs: &[&str]) -> Option<Result<Response, Response>> { None }
