//! Email capture and direct SMTP transport for Molecule APIs.

mod capture;
mod mailgun;
mod sendgrid;

pub use capture::Capture;
pub use mailgun::{Mailgun, MailgunOptions};
pub use sendgrid::{SendGrid, SendGridOptions};
mod smtp;

pub use smtp::{Authentication, Security, Smtp, SmtpConfig};
