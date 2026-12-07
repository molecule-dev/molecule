//! Email capture and direct SMTP transport for Molecule APIs.

mod capture;

pub use capture::Capture;
mod smtp;

pub use smtp::{Authentication, Security, Smtp, SmtpConfig};
