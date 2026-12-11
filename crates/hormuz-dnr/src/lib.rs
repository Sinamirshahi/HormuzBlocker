//! Serde types for declarativeNetRequest rules and a naive reference matcher
//! used by tests and the URL tester (DESIGN.md sections 4 and 9).

#![forbid(unsafe_code)]

pub mod matcher;
pub mod rule;

pub use matcher::{Matcher, Outcome, Request};
pub use rule::*;
